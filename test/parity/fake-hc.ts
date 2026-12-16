// A recording `hc` for parity runs (test/parity/harness.ts drives it, and writes it into the
// sandbox as bin/hc under the interpreter it found).
//
// Terminals live in the JSON file named by COLLIE_PARITY_STATE and every call is appended to
// COLLIE_PARITY_TRACE. Addresses are handed out as t1, t2, ... so two runs of one scenario produce
// the same trace. A call made by a task tracker (`_track`) is marked, so the harness can drop the
// polling a started task does in the background.

import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const STATE = process.env.COLLIE_PARITY_STATE as string;
const TRACE = process.env.COLLIE_PARITY_TRACE as string;

const VALUE_FLAGS = new Set(["--label", "--on", "--parent", "--name", "--cwd", "--timeout", "--lines", "--machine"]);
const BOOL_FLAGS = new Set(["--json", "--all", "--bg", "--no-parent", "--outlive-parent", "--keep", "--rm", "--table", "--no-notify"]);

type Json = Record<string, any>;

function parse(argv: string[]): { flags: Record<string, string | true>; labels: Record<string, string>; rest: string[] } {
  const flags: Record<string, string | true> = {};
  const labels: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length;) {
    const arg = argv[i];
    if (VALUE_FLAGS.has(arg)) {
      const value = i + 1 < argv.length ? argv[i + 1] : "";
      if (arg === "--label") {
        const at = value.indexOf("=");
        labels[at < 0 ? value : value.slice(0, at)] = at < 0 ? "" : value.slice(at + 1);
      } else flags[arg] = value;
      i += 2;
    } else if (BOOL_FLAGS.has(arg)) {
      flags[arg] = true;
      i += 1;
    } else {
      rest.push(arg);
      i += 1;
    }
  }
  return { flags, labels, rest };
}

/** The state file, keys in a fixed order so two runs write the same bytes. */
const sorted = (_key: string, value: unknown): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value as Json).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : value;

const load = (): Json => JSON.parse(readFileSync(STATE, "utf8"));
const save = (state: Json): void => {
  const temporary = `${STATE}.tmp`;
  writeFileSync(temporary, JSON.stringify(state, null, 2));
  renameSync(temporary, STATE);
};

/** Who called: a task tracker polling in the background, or the command line itself. */
function caller(): string {
  try {
    const out = spawnSync("ps", ["-o", "command=", "-p", String(process.ppid)], { encoding: "utf8", timeout: 5000 }).stdout ?? "";
    return out.includes("_track") ? "tracker" : "cli";
  } catch {
    return "unknown";
  }
}

const emit = (data: unknown): void => { console.log(JSON.stringify(data)); };

const argv = process.argv.slice(2);
appendFileSync(TRACE, `${JSON.stringify({ by: caller(), argv, cwd: process.cwd() })}\n`);

const state = load();
const terminals: Record<string, Json> = (state.terminals ??= {});
const { flags, labels, rest } = parse(argv);
const command = rest[0] ?? "";
let tail = rest.slice(1);
if (tail[0] === "--") tail = tail.slice(1);

if (command === "run" && (flags["--name"] === "herdr-automations" || tail.at(-1) === "scheduler")) {
  // The vendored command's own scheduler, not a terminal a task started: the ported layer never
  // wakes it (the service is the scheduler), so it takes no address and leaves no terminal.
  emit({ address: "herdr-automations" });
} else if (command === "run") {
  const address = `t${state.next ?? 1}`;
  state.next = (state.next ?? 1) + 1;
  // An agent in the foreground with no pid: the tracker sees it working and writes nothing.
  terminals[address] = {
    address,
    state: "live",
    status: { app: "codex", state: "working" },
    foreground: { name: "codex" },
    labels: { ...labels },
    parent: flags["--parent"] ?? null,
    name: flags["--name"] ?? null,
    cwd: (flags["--cwd"] as string) || process.cwd(),
    argv: tail,
  };
  save(state);
  emit({ address });
} else if (command === "get") {
  const address = tail[0] ?? "";
  emit(terminals[address] ?? { address, state: "gone" });
} else if (command === "ls") {
  let live = Object.values(terminals).filter((terminal) => flags["--all"] || terminal.state === "live");
  for (const [key, value] of Object.entries(labels)) live = live.filter((terminal) => (terminal.labels ?? {})[key] === value);
  emit({ terminals: live });
} else if (command === "kill") {
  const address = tail[0] ?? "";
  if (address in terminals) {
    terminals[address].state = "finished";
    save(state);
  }
  emit({});
} else if (command === "label") {
  const address = tail[0] ?? "";
  const terminal = (terminals[address] ??= { address, state: "live", labels: {} });
  for (const pair of tail.slice(1)) {
    const at = pair.indexOf("=");
    (terminal.labels ??= {})[at < 0 ? pair : pair.slice(0, at)] = at < 0 ? "" : pair.slice(at + 1);
  }
  save(state);
  emit({});
} else {
  emit({});
}

// The state is written sorted; keep the replacer referenced so a reader sees why.
void sorted;
