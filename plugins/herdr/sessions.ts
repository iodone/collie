// The Claude Code or Codex session a task's agent runs, so it can be resumed later.
//
// The adapter reads the machine: the process tree, the session file Claude Code writes for a pid,
// and the rollout file Codex holds open. What it records is the task's own agent row.

import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { agentRunning, detail } from "./agents.ts";
import type { Json, RuntimeRunner } from "../runtime/runner.ts";
import type { Store } from "../task/store.ts";

const ROLLOUT = /\/rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/** A process and its descendants, as pgrep finds them. */
export function kids(pid: number | string): string[] {
  const found = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  if (found.status !== 0) return [];
  return found.stdout.split(/\s+/).filter(Boolean).flatMap((child) => [child, ...kids(child)]);
}

/** The files a process holds open: /proc where there is one, else lsof. */
export function openFiles(pid: number | string): string[] {
  const fd = `/proc/${pid}/fd`;
  if (existsSync(fd)) {
    const out: string[] = [];
    for (const name of readdirSync(fd)) {
      try { out.push(readlinkSync(join(fd, name))); } catch { /* closed under us */ }
    }
    return out;
  }
  const listed = spawnSync("lsof", ["-p", String(pid), "-Fn"], { encoding: "utf8" });
  if (listed.status !== 0) return [];
  return listed.stdout.split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1));
}

/** (session id, log path) of an agent process or one of its children, or null. Claude Code names
 *  its session in ~/.claude/sessions/<pid>.json; Codex holds its rollout open. */
export function sessionOf(pid: number | string, home: string): { session: string; log: string | null } | null {
  for (const p of [String(pid), ...kids(pid)]) {
    const named = join(home, ".claude", "sessions", `${p}.json`);
    if (existsSync(named)) {
      let session: string | undefined;
      try { session = JSON.parse(readFileSync(named, "utf8")).sessionId; } catch { session = undefined; }
      if (session) {
        const base = join(home, ".claude", "projects");
        const log = existsSync(base)
          ? readdirSync(base).map((dir) => join(base, dir, `${session}.jsonl`)).find((path) => existsSync(path)) ?? null
          : null;
        return { session, log };
      }
    }
    for (const file of openFiles(p)) {
      const rollout = ROLLOUT.exec(file);
      if (rollout) return { session: rollout[1], log: file };
    }
  }
  return null;
}

/** Records each live agent's current session (it changes on /clear). */
export async function refreshSessions(input: {
  store: Store; task: Json; live: Json[]; run: RuntimeRunner; home: string;
}): Promise<void> {
  for (const agent of input.live) {
    const terminal = await detail(input.run, agent);
    const pid = terminal.foreground?.pid;
    const record = (input.task.agents ?? []).find((item: Json) => item.address === terminal.address);
    if (!pid || !record || !agentRunning(terminal)) continue;
    const found = sessionOf(pid, input.home);
    if (!found) continue;
    if ((record.session ?? null) === found.session && (record.log ?? null) === found.log) continue;
    record.session = found.session;
    record.log = found.log;
    input.store.dirty = true;
  }
}
