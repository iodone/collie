// The Claude Code or Codex session a task's agent runs, so it can be resumed later.
//
// The adapter reads the machine: the process tree, the session file Claude Code writes for a pid,
// and the rollout file Codex holds open. What it records is the task's own agent row.

import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { agentRunning, detail } from "./agents.ts";
import type { Json, RuntimeRunner } from "../runtime/runner.ts";
import type { Store } from "../task/store.ts";

const execFileAsync = promisify(execFile);
const ROLLOUT = /\/rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/** stdout of a bounded probe: "" when the process is gone or the probe fails. */
async function probe(file: string, args: string[], timeout: number): Promise<string> {
  try {
    return (await execFileAsync(file, args, { encoding: "utf8", timeout, killSignal: "SIGKILL" })).stdout;
  } catch {
    return "";
  }
}

/** A process and its descendants, as pgrep finds them. Async: session reads run on the list and
 *  watch paths, where a synchronous probe would hold the service's event loop. */
export async function kids(pid: number | string): Promise<string[]> {
  const out = await probe("pgrep", ["-P", String(pid)], 1_000);
  const found: string[] = [];
  for (const child of out.split(/\s+/).filter(Boolean)) found.push(child, ...await kids(child));
  return found;
}

/** The files a process holds open: /proc where there is one, else lsof. */
export async function openFiles(pid: number | string): Promise<string[]> {
  const fd = `/proc/${pid}/fd`;
  if (existsSync(fd)) {
    const out: string[] = [];
    for (const name of readdirSync(fd)) {
      try { out.push(readlinkSync(join(fd, name))); } catch { /* closed under us */ }
    }
    return out;
  }
  const out = await probe("lsof", ["-p", String(pid), "-Fn"], 2_000);
  return out.split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1));
}

/** The session named for a process in Claude Code's sessions folder, or null. */
function namedSession(pid: string, home: string): { session: string; log: string | null } | null {
  const named = join(home, ".claude", "sessions", `${pid}.json`);
  if (!existsSync(named)) return null;
  let session: string | undefined;
  try { session = JSON.parse(readFileSync(named, "utf8")).sessionId; } catch { session = undefined; }
  if (!session) return null;
  const base = join(home, ".claude", "projects");
  const log = existsSync(base)
    ? readdirSync(base).map((dir) => join(base, dir, `${session}.jsonl`)).find((path) => existsSync(path)) ?? null
    : null;
  return { session, log };
}

/** (session id, log path) of an agent process or one of its children, or null. Claude Code names
 *  its session in ~/.claude/sessions/<pid>.json; Codex holds its rollout open. */
export async function sessionOf(pid: number | string, home: string): Promise<{ session: string; log: string | null } | null> {
  const direct = namedSession(String(pid), home);
  if (direct) return direct;
  for (const p of [String(pid), ...await kids(pid)]) {
    const named = p === String(pid) ? null : namedSession(p, home);
    if (named) return named;
    for (const file of await openFiles(p)) {
      const rollout = ROLLOUT.exec(file);
      if (rollout) return { session: rollout[1], log: file };
    }
  }
  return null;
}

const LOOK_BACK_MS = 60_000;

/** An ISO timestamp ("2026-11-05T08:30:43.116Z") in ms, or null. */
function stampMs(stamp: unknown): number | null {
  const parsed = Date.parse(String(stamp ?? "").replace("Z", "+00:00"));
  return Number.isNaN(parsed) ? null : parsed;
}

function words(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((part) => part && typeof part === "object").map((part: Json) => String(part.text ?? "")).join("\n");
  return "";
}

/** (when, first message) a log starts with: Claude Code's first user entry, Codex's session_meta
 *  and first user message. (null, "") when it has none in its first lines. */
function start(path: string): [number | null, string] {
  let at: number | null = null;
  let said = "";
  try {
    const lines = readFileSync(path, "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      if (index > 80) break;
      let entry: Json;
      try { entry = JSON.parse(line); } catch { continue; }
      const payload = entry.payload ?? {};
      if (entry.type === "session_meta") at ??= stampMs(payload.timestamp ?? entry.timestamp);
      else if (entry.type === "user" && !entry.isMeta) {
        at ??= stampMs(entry.timestamp);
        said = words(entry.message?.content);
      } else if (entry.type === "response_item" && payload.role === "user") {
        const text = words(payload.content);
        // Not Codex's own <environment_context> or instructions.
        if (!text.trimStart().startsWith("<")) { at ??= stampMs(entry.timestamp); said = text; }
      }
      if (said) break;
    }
  } catch { /* not readable */ }
  return [at, said];
}

const glob = (pattern: string): string[] => {
  try {
    return [...new Bun.Glob(pattern).scanSync({ absolute: true, onlyFiles: true })].sort();
  } catch {
    return [];
  }
};

/** Claude Code's projects folder for a cwd: every character but a letter or digit becomes "-". */
export const projectDir = (home: string, folder: string): string => join(home, ".claude", "projects", folder.replace(/[^A-Za-z0-9]/g, "-"));

function logBySession(home: string, kind: "claude" | "codex", session: string): string | null {
  const found = kind === "codex"
    ? glob(join(home, ".codex", "sessions", "*", "*", "*", `rollout-*${session}.jsonl`))
    : glob(join(home, ".claude", "projects", "*", `${session}.jsonl`));
  return found[0] ?? null;
}

/** The log of an agent row of a task, run in one of `folders`, or null: by its session when it
 *  has one, else the earliest log of its kind that started from its launch on and whose first
 *  message names its task. */
export function findLog(input: { home: string; agent: Json; ref: string; folders: (string | null | undefined)[]; taken?: Set<string> }): string | null {
  const { agent, home, ref } = input;
  const kind = agent.agent === "codex" ? "codex" : "claude";
  if (agent.session) return logBySession(home, kind, String(agent.session));
  const at = agent.at;
  if (!at) return null;
  const end = agent.ended || at + 86_400_000;
  const taken = input.taken ?? new Set<string>();
  let files: string[];
  if (kind === "codex") {
    const days = new Set([-86_400_000, 0, 86_400_000].map((offset) => new Date(at + offset).toISOString().slice(0, 10)));
    files = [...days].flatMap((day) => glob(join(home, ".codex", "sessions", day.slice(0, 4), day.slice(5, 7), day.slice(8, 10), "rollout-*.jsonl")));
  } else {
    const folders = [...new Set(input.folders.filter((folder): folder is string => Boolean(folder)))];
    files = folders.flatMap((folder) => glob(join(projectDir(home, folder), "*.jsonl")));
  }
  const named = new RegExp(`(?<![\\w-])${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);
  let best: [number, string] | null = null;
  for (const file of files) {
    if (taken.has(file)) continue;
    try { if (statSync(file).mtimeMs < at - LOOK_BACK_MS) continue; } catch { continue; }
    const [started, said] = start(file);
    if (started === null || started < at - LOOK_BACK_MS || started > end || !named.test(said)) continue;
    if (!best || started < best[0]) best = [started, file];
  }
  return best ? best[1] : null;
}

/** Records the log of each of a task's ended agents that has none (looked for once each). */
export function findLostLogs(input: { store: Store; task: Json; home: string; now: number }): boolean {
  const { task } = input;
  const folders = [task.worktree, input.store.loc.folder];
  const taken = new Set<string>((task.agents ?? []).filter((agent: Json) => agent.log).map((agent: Json) => String(agent.log)));
  let dirty = false;
  for (const agent of task.agents ?? []) {
    if (agent.log || agent.log_looked) continue;
    const log = findLog({ home: input.home, agent, ref: input.store.ref(task), folders: [...folders, agent.cwd], taken });
    agent.log_looked = input.now;
    if (log) { agent.log = log; taken.add(log); }
    dirty = true;
  }
  return dirty;
}

/** Records each live agent's current session (it changes on /clear). */
export async function refreshSessions(input: {
  store: Store; task: Json; live: Json[]; run: RuntimeRunner; home: string;
}): Promise<void> {
  for (const agent of input.live) {
    // A caller that already detailed its agents (the list projection does) hands over the merged
    // row; only a raw hc ls row needs another read.
    const terminal = agent.foreground ? agent : await detail(input.run, agent);
    const pid = terminal.foreground?.pid;
    const record = (input.task.agents ?? []).find((item: Json) => item.address === terminal.address);
    if (!pid || !record || !agentRunning(terminal)) continue;
    const found = await sessionOf(pid, input.home);
    if (!found) continue;
    if ((record.session ?? null) === found.session && (record.log ?? null) === found.log) continue;
    record.session = found.session;
    record.log = found.log;
    input.store.dirty = true;
  }
}
