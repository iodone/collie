// The reach map from this machine: its own node (herdr-core, the links it sees, its spaces and
// live Coordinators, the ssh hosts its config and Tailscale name), checked over ssh, and the next
// hops through each link that works. IO only; the routes are the kernel's.

import {execFile} from "node:child_process";
import {readFileSync} from "node:fs";
import {homedir, hostname, type as osType} from "node:os";
import {basename, join} from "node:path";
import {promisify} from "node:util";
import {nodes, type Json, type Node} from "../../kernel/reach.ts";
import {readPassState, writePassState} from "../state/pass-state.ts";
import {tryAcquireSpan} from "../state/span.ts";
import type {StoreRoot} from "../task/store.ts";
import type {RuntimeRunner} from "../runtime/runner.ts";

const execFileAsync = promisify(execFile);

export const REACH_EVERY_MS = 5 * 60_000; // the loop refreshes the reach map this often
export const REACH_DEPTH = 3; // hops the map follows past this machine
const SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=4", "-o", "StrictHostKeyChecking=yes", "-o", "LogLevel=ERROR"];
/** How the probe runs on another machine: the same command it is here. */
const PROBE = ["collie", "_probe", "--json"];

/** A command's result, never thrown: a machine that does not answer is an answer. */
export type Sh = (argv: string[], options?: { timeout?: number }) => Promise<{ code: number; out: string; err: string; timedOut?: boolean }>;

export const defaultSh: Sh = async (argv, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), { timeout: (options?.timeout ?? 20) * 1000, encoding: "utf8" });
    return { code: 0, out: stdout, err: stderr };
  } catch (error) {
    const failure = error as { code?: number; killed?: boolean; stdout?: string; stderr?: string; message?: string };
    const timedOut = Boolean(failure.killed) || failure.code === "ETIMEDOUT";
    return {
      code: typeof failure.code === "number" && failure.code !== "ETIMEDOUT" ? failure.code : 255,
      out: failure.stdout ?? "", err: timedOut ? "timed out" : failure.stderr ?? failure.message ?? "", ...(timedOut ? { timedOut } : {}),
    };
  }
};

const js = (text: string): Json | null => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
};
const lastLine = (text: string): string => text.trim().split("\n").at(-1) ?? "";

/** This machine's own node, its links checked, and its next hops. */
export async function probeNode(input: {
  run: RuntimeRunner; sh?: Sh; home?: string; depth?: number; seen?: string[]; timeout?: number;
}): Promise<Node> {
  const sh = input.sh ?? defaultSh;
  const home = input.home ?? homedir();
  const depth = input.depth ?? REACH_DEPTH;
  const seen = input.seen ?? [];
  const timeout = input.timeout ?? 90;
  const hc = async (args: string[]): Promise<Json | null> => js(await input.run("hc", args).catch(() => "null") || "null");
  const me: Node = { host: hostname(), user: process.env.USER ?? basename(home), os: osType(), hc: false, links: [] };
  const core = (await hc(["server", "status", "--json"]))?.core ?? null;
  me.core = core;
  me.hc = Boolean(core) || (await input.run("hc", ["--version"]).then(() => true, () => false));
  try {
    me.tools = JSON.parse(readFileSync(join(home, ".herdr", "tools.json"), "utf8")).version ?? null;
  } catch { me.tools = null; }

  if (me.hc) {
    for (const machine of (await hc(["machine", "ls", "--json"]))?.machines ?? []) {
      if (!machine.temporary) {
        me.links!.push({ how: "herdr-core", to: machine.name, id: machine.id, target: machine.target, state: machine.state, ok: machine.state === "connected" });
      }
    }
    // Coordinators: live terminals labelled herdr.role=coordinator, or started from the coordinator template.
    const found = new Map<string, Json>();
    for (const [args, filtered] of [[["--label", "herdr.role=coordinator"], true], [[], false]] as [string[], boolean][]) {
      for (const terminal of (await hc(["ls", "--json", ...args]))?.terminals ?? []) {
        if (String(terminal.address ?? "").includes("/") || terminal.state !== "live") continue;
        if (filtered || terminal.template === "coordinator") found.set(terminal.address, terminal);
      }
    }
    const docs = join(process.env.XDG_STATE_HOME ?? join(home, ".local", "state"), "herdr-core", "default", "docs.json");
    let spaces: Json[] = [];
    try {
      spaces = (JSON.parse(readFileSync(docs, "utf8"))?.["herdr-app"]?.value ?? {}).spaces ?? [];
    } catch { spaces = []; }
    me.spaces = spaces.map((space) => ({ id: space.id, name: space.name, folder: space.folder, machine: space.machine, icon: space.icon }));
    const names = new Map(me.spaces.map((space) => [space.id, space]));
    me.assistants = [];
    for (const address of found.keys()) {
      const terminal = await hc(["get", address, "--json"]) ?? {};
      const labels = terminal.labels ?? {};
      const space = labels["herdr.space"] ?? labels["herdr.coordinator.space"];
      if (terminal.state !== "live" || !(labels["herdr.role"] === "coordinator" || terminal.template === "coordinator")) continue;
      const known = names.get(space) ?? {};
      me.assistants.push({
        address, space, space_name: known.name ?? (basename(String(terminal.cwd ?? "")) || null),
        folder: known.folder ?? terminal.cwd, template: terminal.template, name: terminal.name,
      });
    }
  }

  // ssh: the hosts its own config names, and its online Tailscale peers; batch mode, no new host keys.
  const hosts = new Map<string, Json>();
  try {
    for (const line of readFileSync(join(home, ".ssh", "config"), "utf8").split("\n")) {
      const parts = line.split(/\s+/).filter(Boolean);
      if (parts.length > 1 && parts[0].toLowerCase() === "host") {
        for (const host of parts.slice(1)) if (!/[*?!]/.test(host)) hosts.set(host, { how: "ssh", to: host, over: "ssh config" });
      }
    }
  } catch { /* no ssh config */ }
  const tailscale = await sh(["tailscale", "status", "--json"], { timeout: 8 });
  if (tailscale.code === 0) {
    for (const peer of Object.values(js(tailscale.out)?.Peer ?? {}) as Json[]) {
      const dns = String(peer.DNSName ?? "").replace(/\.$/, "");
      if (!dns) continue;
      me.links!.push({ how: "tailscale", to: dns.split(".")[0], name: peer.HostName, target: dns, os: peer.OS, ok: Boolean(peer.Online), state: peer.Online ? "online" : "offline" });
      if (peer.Online && !["iOS", "android"].includes(String(peer.OS)) && !hosts.has(dns)) hosts.set(dns, { how: "ssh", to: dns, over: "tailscale" });
    }
  }
  await Promise.all([...hosts.values()].map(async (link) => {
    const answer = await sh([...SSH, link.to, 'PATH="$HOME/.local/bin:/usr/local/bin:$PATH"; hc server status --json 2>/dev/null || echo "{}"'], { timeout: 10 });
    link.ok = answer.code === 0;
    const why = (answer.err.trim().split("\n").at(-1) || "no answer").slice(0, 120);
    link.state = answer.code === 0 ? "ok" : why.includes("Host key verification failed") ? "host key not trusted here" : why;
    if (answer.code === 0) {
      const found = js(lastLine(answer.out))?.core;
      if (found) {
        link.id = found.id;
        link.core = found.name;
      }
    }
  }));
  for (const link of hosts.values()) {
    if (!(core && link.id === core.id)) me.links!.push(link);
  }

  // Next hops: through each link that works, to a machine with herdr-core nobody on the way looks at.
  if (depth > 0 && core) {
    const look = me.links!.filter((link) => link.ok && link.id && ["herdr-core", "ssh"].includes(link.how) && !seen.includes(link.id));
    const chosen = new Map<string, Json>();
    for (const link of [...look].sort((a, b) => (a.how !== "herdr-core" ? 1 : 0) - (b.how !== "herdr-core" ? 1 : 0))) {
      if (!chosen.has(link.id)) chosen.set(link.id, link);
    }
    const seen2 = [...new Set([...seen, core.id, ...chosen.keys()])].sort();
    const sub = JSON.stringify({ depth: depth - 1, seen: seen2, timeout: Math.max(15, timeout - 15) });
    await Promise.all([...chosen.values()].map(async (link) => {
      const argv = link.how === "herdr-core"
        ? ["hc", "exec", "--on", link.to, "--timeout", String(timeout), "--", ...PROBE, sub]
        : [...SSH, link.to, `${PROBE.join(" ")} ${JSON.stringify(sub)}`];
      const answer = await sh(argv, { timeout: timeout + 10 });
      const parsed = answer.out.trim() ? js(lastLine(answer.out)) : null;
      link.next = parsed ?? { error: (answer.err.trim() || answer.out.trim() || "no answer").slice(-200) };
    }));
  }
  return me;
}

/** The reach map from this machine, hops and all, checked now. */
export async function probe(input: { root: StoreRoot; run: RuntimeRunner; sh?: Sh; home?: string; now: number }): Promise<Json> {
  let graph: Node;
  try {
    graph = await probeNode(input);
  } catch (error) {
    throw new Error(`the reach check failed: ${String(error instanceof Error ? error.message : error).slice(-300)}`);
  }
  const map = { at: input.now, graph };
  writePassState(input.root.db, "reach", map);
  return map;
}

const readMap = (root: StoreRoot): Json | null => {
  const map = readPassState(root.db, "reach");
  return Object.keys(map).length ? map : null;
};

/** The map as last checked, or a fresh one when it is older than maxAge (one check at a time; a
 *  second waits and reads the first's). */
export async function reach(input: {
  root: StoreRoot; run: RuntimeRunner; now: number; refresh?: boolean; maxAge?: number; sh?: Sh; home?: string;
  /** The map as last checked, never a probe of its own: what a reader wants. */
  stored?: boolean;
}): Promise<Json> {
  let map = readMap(input.root);
  if (input.stored) return map ?? { at: 0, graph: null };
  if (input.refresh || !map || input.now - (map.at ?? 0) > (input.maxAge ?? REACH_EVERY_MS * 2)) {
    const release = tryAcquireSpan("the reach pass's state", true);
    // One check at a time: while one runs, a second reads what there is and leaves the answer to it.
    if (!release) return map ?? { at: 0, graph: null };
    try {
      const again = readMap(input.root);
      map = again && (again.at ?? 0) > ((map ?? {}).at ?? 0) && !input.refresh
        ? again
        : await probe({ root: input.root, run: input.run, now: input.now, ...(input.sh ? { sh: input.sh } : {}), ...(input.home ? { home: input.home } : {}) });
    } finally {
      release();
    }
  }
  return map;
}

/** The map's machines, for a reader: [{route, core, host, os, tools, links}] and the graph. */
export function reachView(map: Json): Json {
  return {
    at: map.at, from: map.graph?.core?.name ?? null,
    machines: nodes(map.graph).map(({ node, route }) => ({
      route: route.length > 0 ? route.map((hop) => hop.to).join(">") : null,
      core: node.core, host: node.host, os: node.os, tools: node.tools,
      links: (node.links ?? []).map(({ next, ...link }) => link),
    })),
    graph: map.graph,
  };
}
