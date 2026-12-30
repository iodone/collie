// Starting one agent for a task: an hc child of the Space's assistant, reached through the Tasks
// panel, labelled so every window and the service find it again.
//
// The adapter does the IO — herdr calls, the role's template file, the tracker — and the words come
// from the kernel: kernel/launch-argv.ts for how the terminal runs the agent, kernel/labels.ts for
// what the terminal is called.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LABELS } from "../../kernel/labels.ts";
import { cleanEnv, inShell, lowPriority, ownArgv, resumeArgv } from "../../kernel/launch-argv.ts";
import { ensureOmpAllow, ompConfigPath } from "../../kernel/omp-allow.ts";
import { WORKER_TEMPLATE } from "../../kernel/roles.ts";
import { bare } from "../../kernel/settings.ts";
import { runtimeJson, type Json, type RuntimeRunner } from "../runtime/runner.ts";

export type AgentRecord = { address: string; agent: string; argv: string[]; at: number; resume?: boolean; parent?: string };

/** Everything about this machine that shapes a launch; read once by the caller. */
export type LaunchMachine = {
  entry: string; browserPath: string | null; shell: string; platform: string;
  lowPriority: boolean; scope: string[] | null; memoryCap: number | null;
  ompConfig?: string | null;
};

const parse = (text: string): Json | null => {
  try { const value = JSON.parse(text || "{}"); return value && typeof value === "object" ? value as Json : null; } catch { return null; }
};

/** An Assistant's terminal: its role label, or the template it runs as. */
export const isAssistant = (terminal: Json): boolean =>
  terminal?.labels?.[LABELS.role] === "assistant" || terminal?.template === "assistant";

/** The live assistants' addresses on this machine (without labels: hc get each). */
export async function assistants(run: RuntimeRunner): Promise<string[]> {
  // Only assistants get an hc get (labels): there can be thousands of terminals.
  const listed = JSON.parse(await run("hc", ["ls", "--json"]).catch(() => "{}") || "{}").terminals ?? [];
  const found: Json[] = listed.filter((terminal: Json) => terminal.template === "assistant");
  const byRole = JSON.parse(await run("hc", ["ls", "--label", `${LABELS.role}=assistant`, "--json"]).catch(() => "{}") || "{}").terminals ?? [];
  return [...new Set([...found, ...byRole]
    .filter((terminal: Json) => terminal.state === "live" && !String(terminal.address).includes("/"))
    .map((terminal: Json) => String(terminal.address)))];
}

/** A assistant to report to, if it's still there (one that restarted has a new address). */
export async function liveParent(run: RuntimeRunner, address?: string | null): Promise<string | null> {
  if (!address) return null;
  const terminal = parse(await run("hc", ["get", address, "--json"]).catch(() => "null"));
  return terminal && terminal.state === "live" ? address : null;
}

/** The tab a assistant lives in, or null when the address isn't a assistant. */
export async function assistantTab(run: RuntimeRunner, address?: string | null): Promise<string | null> {
  if (!address) return null;
  const terminal = parse(await run("hc", ["get", address, "--json"]).catch(() => "null"));
  if (!terminal || !isAssistant(terminal)) return null;
  return terminal.labels?.[LABELS.tab] ?? terminal.labels?.[LABELS.assistantTab] ?? null;
}

/** The Space's live assistant on this machine, or null. */
export async function assistantIn(run: RuntimeRunner, space?: string | null): Promise<string | null> {
  if (!space) return null;
  const listed = (parse(await run("hc", ["ls", "--json"]))?.terminals ?? []).filter((terminal: Json) => terminal.template === "assistant");
  const byRole = parse(await run("hc", ["ls", "--label", `${LABELS.role}=assistant`, "--json"]))?.terminals ?? [];
  const addresses = [...new Set([...listed, ...byRole]
    .filter((terminal: Json) => terminal.state === "live" && !String(terminal.address).includes("/"))
    .map((terminal: Json) => String(terminal.address)))];
  for (const address of addresses) {
    const terminal = parse(await run("hc", ["get", address, "--json"]).catch(() => "null"));
    if (!terminal || terminal.state !== "live") continue;
    const spaces = [terminal.labels?.[LABELS.space], terminal.labels?.[LABELS.assistantSpace]];
    if (spaces.includes(bare(space))) return address;
  }
  return null;
}

/** A task agent's parent: the given one while it's live, else the Space's assistant. */
export async function parentFor(run: RuntimeRunner, parent: string | null | undefined, space: string): Promise<string | null> {
  return (await liveParent(run, parent)) ?? (await assistantIn(run, space));
}

/** The agent's hc name: driver-fold-4 (hc allows no @), never one a live terminal already has. */
export async function agentName(run: RuntimeRunner, ref: string, suffix?: string): Promise<string> {
  let base = `driver-${ref}`.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  if (suffix) base += `-${suffix}`;
  base = base.slice(0, 32).replace(/-+$/, "");
  for (let n = 1; n < 20; n++) {
    const name = n === 1 ? base : `${base.slice(0, 32 - String(n).length - 1).replace(/-+$/, "")}-${n}`;
    const terminal = parse(await run("hc", ["get", name, "--json"]).catch(() => "null"));
    if (!terminal || terminal.state !== "live") return name;
  }
  return `${base.slice(0, 24).replace(/-+$/, "")}-${Math.random().toString(16).slice(2, 8)}`;
}

/** One of a machine's own settings (low_priority, worker_memory): Everywhere's machine layer, then
 *  this machine's; set in neither: the default. */
export function machineOption(settings: Json, name: string, fallback?: unknown): unknown {
  const key = settings.here || "local";
  let out = fallback;
  for (const layer of [settings.everywhere?.machine, settings.machines?.[key]?.machine]) {
    if (layer && typeof layer === "object" && name in layer) out = (layer as Json)[name];
  }
  return out;
}

/** What this machine says about a launch: its CLI, its shell, its browser. */
export function machineOf(settings: Json, env: Record<string, string | undefined>): LaunchMachine {
  const which = (name: string): string | null => {
    for (const dir of (env.PATH ?? "").split(":")) {
      if (!dir) continue;
      try { readFileSync(join(dir, name)); return join(dir, name); } catch { /* not here */ }
    }
    return null;
  };
  const low = machineOption(settings, "low_priority", true);
  const cap = machineOption(settings, "worker_memory");
  return {
    entry: env.COLLIE_ENTRY ?? "collie",
    browserPath: which("herdr-browser"),
    shell: env.SHELL || "/bin/sh",
    platform: process.platform === "darwin" ? "darwin" : process.platform,
    lowPriority: low !== false,
    // A scope of its own exists only where systemd's user manager runs; probing it is the adapter's.
    scope: null,
    memoryCap: typeof cap === "number" ? cap : null,
    ompConfig: ompConfigPath(env),
  };
}

/** The worker role's instructions, creating the template file when it is missing. */
export function roleInstructions(templates: string): string {
  const path = join(templates, "roles", "worker.md");
  let text: string | null = null;
  try { text = readFileSync(path, "utf8"); } catch { text = null; }
  // An upgraded machine keeps the role file it was seeded with. Old Collie templates still name
  // Shepherdr and removed `collie-task` commands, which the task agent would read as the truth;
  // replace such a legacy template with the current one, and keep any other template as written.
  const legacy = text !== null && (text.includes("Shepherdr") || text.includes("collie-task"));
  if (text !== null && !legacy) {
    const front = /^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(text);
    return (front ? text.slice(front[0].length) : text).trim();
  }
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), ".worker.md.tmp");
  writeFileSync(temporary, WORKER_TEMPLATE);
  renameSync(temporary, path);
  const front = /^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(WORKER_TEMPLATE);
  return (front ? WORKER_TEMPLATE.slice(front[0].length) : WORKER_TEMPLATE).trim();
}

/** Starts one agent for the task with no tab or pane of its own. */
export async function launchAgent(input: {
  run: RuntimeRunner; machine: LaunchMachine;
  key: string; ref: string; space: string; argv: string[]; cwd: string;
  message?: string | null; parent?: string | null; resume?: string[] | null; now: number;
}): Promise<AgentRecord> {
  const { run, machine } = input;
  // The caller resolved the parent (as begin does): resolving again would ask herdr twice.
  const parent = input.parent ?? null;
  const tab = await assistantTab(run, parent);
  const name = await agentName(run, input.ref);
  const agent = input.argv[0].split("/").at(-1)!;

  const labels = [
    "--label", `${LABELS.task}=${input.key}`,
    "--label", `${LABELS.taskSpace}=${bare(input.space)}`,
    "--label", `${LABELS.agent}=${agent}`,
    ...(tab ? ["--label", `${LABELS.assistant}=${tab}`] : []),
  ];
  const relation = parent ? ["--parent", parent, "--outlive-parent"] : ["--no-parent"];
  const ompConfig = machine.ompConfig ? ensureOmpAllow(machine.ompConfig, machine.browserPath) : null;
  let command = ownArgv(input.resume ?? input.argv, { entry: machine.entry, browserPath: machine.browserPath, ompConfig });
  if (input.message) command = [...command, input.message];
  const wrapped = lowPriority(
    cleanEnv(["env", `HERDR_BROWSER_TASK=${input.key}`, ...inShell(command, machine.shell, machine.platform)]),
    name,
    {
      enabled: machine.lowPriority, platform: machine.platform, scope: machine.scope,
      memoryCap: machine.memoryCap, unitSuffix: Math.random().toString(16).slice(2, 8),
    },
  );

  const stdout = await run("hc", ["run", "--bg", "--json", "--keep", "--cwd", input.cwd, "--name", name, ...labels, ...relation, "--", ...wrapped]);
  const started = parse(stdout);
  if (!started?.address) throw new Error("hc run failed");
  return {
    address: String(started.address), agent, argv: input.argv, at: input.now,
    ...(input.resume ? { resume: true } : {}), ...(parent ? { parent } : {}),
  };
}

/** The argv that continues a session, or null for an agent that cannot. */
export const sessionArgv = resumeArgv;
export { runtimeJson };
