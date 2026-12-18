// The Coordinator directory and messages between Coordinators: every live Coordinator on every machine
// reachable from here, and a message to one of them — here as news is (typed in, held while the
// person writes), on another machine as a plain send on its own machine, reached through the
// route. IO only; the routes are the kernel's.

import { find, hops, nodes, pathBack, routeText, type Json, type Row } from "../../kernel/reach.ts";
import { quoted } from "../../kernel/format.ts";
import { sendOrHold } from "../agent/news.ts";
import { typing, type ScreenReader } from "../agent/screen.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";
import type { StoreRoot } from "../task/store.ts";
import { reach, type Sh } from "./reach.ts";

const ATTACH = 'hc attach --observe "$1" </dev/null 2>/dev/null & p=$!; sleep 1; kill $p 2>/dev/null; wait $p 2>/dev/null; true';

/** Every live Coordinator on every machine reachable from here: [{target, machine, route, how,
 *  address, space, space_name, folder}]. target is how to address it (vm-demo/t3, laptop>vm-x/t3,
 *  t3 here). */
export async function directory(input: {
  root: StoreRoot; run: RuntimeRunner; now: number; refresh?: boolean; maxAge?: number; sh?: Sh; home?: string;
}): Promise<{ map: Json; rows: Row[] }> {
  const map = await reach(input);
  const rows: Row[] = [];
  for (const { node, route } of nodes(map.graph)) {
    const r = routeText(route);
    for (const coordinator of node.assistants ?? []) {
      rows.push({
        target: r ? `${r}/${coordinator.address}` : coordinator.address, machine: node.core?.name ?? null,
        route: r || null, how: route.map((hop) => hop.how), ...coordinator,
      });
    }
  }
  return { map, rows };
}

/** hc send on the receiver's own machine, reached through the route: there it's a plain send, as
 *  news is (no <hc from> of this machine's). Mid-turn, Claude Code's "send now". */
export async function deliver(input: {
  names: string[]; hows: string[]; address: string; text: string; sh: Sh; now: number; sleep?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const there = async (inner: string[]): Promise<{ code: number; out: string; err: string }> => input.sh(hops(input.names, input.hows, inner), { timeout: 90 });
  const pause = input.sleep ?? ((ms: number) => Bun.sleep(ms));
  const screen: ScreenReader = async (address) => (await there(["sh", "-c", ATTACH, "sh", address])).out;
  // Not into words the person is writing to it: a minute for them to finish.
  for (let i = 0; i < 12; i++) {
    const terminal = JSON.parse((await there(["hc", "get", input.address, "--json"])).out || "null");
    if (!(await typing({ run: async () => "", address: input.address, terminal, now: input.now, screen }))) break;
    if (i === 11) throw new Error("not sent: the person is writing to that Coordinator right now; try again in a few minutes");
    await pause(5000);
  }
  if ((await there(["hc", "send", input.address, input.text])).code !== 0) return false;
  for (let i = 0; i < 3; i++) {
    await pause(400);
    if ((await there(["hc", "read", input.address, "--lines", "40"])).out.toLowerCase().includes("ctrl+enter to send now")) {
      await there(["hc", "keys", input.address, "ctrl+enter"]);
      break;
    }
  }
  return true;
}

const esc = (value: unknown): string => String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** A message to another Coordinator, here or on a machine reachable from here. */
export async function tell(input: {
  target: string; text: string; root: StoreRoot; run: RuntimeRunner; now: number; sender?: string; home: string;
  sh?: Sh; screen?: ScreenReader; sleep?: (ms: number) => Promise<void>;
}): Promise<Json> {
  const probeInput = { root: input.root, run: input.run, now: input.now, ...(input.sh ? { sh: input.sh } : {}), ...(input.home ? { home: input.home } : {}) };
  let { map, rows } = await directory({ ...probeInput, maxAge: 30_000 });
  let hits = find(rows, input.target);
  if (hits.length === 0) {
    ({ map, rows } = await directory({ ...probeInput, refresh: true, maxAge: 30_000 }));
    hits = find(rows, input.target);
  }
  if (hits.length === 0) throw new Error(`no live Coordinator ${quoted(input.target)} reachable from here (collie machine reach --coordinators lists them)`);
  if (hits.length > 1) throw new Error(`${quoted(input.target)} is more than one Coordinator: ${hits.map((hit) => hit.target).join(", ")}`);
  const to = hits[0];
  const me = input.sender ?? process.env.HC_TERMINAL_ID ?? "";
  const graph = map.graph ?? {};
  const here = graph.core ?? {};
  const mine = (graph.assistants ?? []).find((coordinator: Json) => coordinator.address === me) ?? null;
  const receiver = nodes(graph).find(({ route }) => routeText(route) === (to.route ?? ""))?.node ?? {};
  const back = to.route ? pathBack(graph, receiver.core?.id, here.id) : [];
  const attrs: Record<string, string> = {
    from: back && back.length > 0 ? `${back.join(">")}/${me}` : Array.isArray(back) ? me : `${here.name}/${me}`,
    machine: here.name ?? "", space: mine?.space_name ?? mine?.space ?? "",
    "can-reply": back !== null && me ? "yes" : "no",
  };
  const message = `<herdr-assistant ${Object.entries(attrs).map(([key, value]) => `${key}="${esc(value)}"`).join(" ")}>`
    + input.text.replaceAll("</herdr-assistant", "&lt;/herdr-assistant") + "</herdr-assistant>";
  let ok: boolean;
  let held = false;
  if (!to.route) {
    // While the person writes to it, it waits for them (the news pass's held messages).
    const got = await sendOrHold({
      db: input.root.db, run: input.run, address: to.address, text: message, how: "news",
      now: input.now, home: input.home, ...(input.screen ? { screen: input.screen } : {}),
    });
    ok = Boolean(got);
    held = got === "held";
  } else {
    ok = await deliver({
      names: to.route!.split(">"), hows: to.how ?? [], address: to.address, text: message, sh: input.sh ?? (await import("./reach.ts")).defaultSh,
      now: input.now, ...(input.sleep ? { sleep: input.sleep } : {}),
    });
  }
  if (!ok) throw new Error(`couldn't deliver to ${to.target}`);
  return { to: to.target, space: to.space_name ?? null, can_reply: attrs["can-reply"] === "yes", from: attrs.from, held };
}
