// An agent's session log (Claude Code's or Codex's JSONL): its tail, the conversation so far, and
// the ask herdr's chat hook holds for a terminal. IO only.

import { closeSync, openSync, readSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fromPerson, said, type Json } from "./provider.ts";

/** The last lines of an agent's session log, as text; [] when it can't be read. A first line cut
 *  in half is left out. */
export function logLines(log: string | null | undefined, size = 262_144): string[] {
  if (!log) return [];
  try {
    const handle = openSync(log, "r");
    try {
      const total = statSync(log).size;
      const from = Math.max(0, total - size);
      const buffer = Buffer.alloc(total - from);
      readSync(handle, buffer, 0, buffer.length, from);
      const lines = buffer.toString("utf8").split("\n");
      // A first line cut in half is left out.
      return from > 0 ? lines.slice(1) : lines;
    } finally {
      closeSync(handle);
    }
  } catch {
    return [];
  }
}

/** The last lines of an agent's session log, parsed; [] when it can't be read. */
export function logTail(log: string | null | undefined, size = 262_144): Json[] {
  const out: Json[] = [];
  for (const raw of logLines(log, size)) {
    try {
      const entry = JSON.parse(raw);
      if (entry && typeof entry === "object" && !Array.isArray(entry)) out.push(entry as Json);
    } catch { /* not a line */ }
  }
  return out;
}

/** The log a task's agent recorded, or null. */
export function agentLog(task: Json, address?: string): string | null {
  const rows = (task.agents ?? []).filter((agent: Json) => agent.log && (address === undefined || agent.address === address));
  return rows.length > 0 ? String(rows.at(-1).log) : null;
}

/** The ask herdr's chat hook holds for this terminal (mods/chat/ask-hook.sh), or null. */
export function heldAsk(home: string, address: string): Json | null {
  const dir = join(home, ".config", "herdr-app", "data", "chat-asks", "req");
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.startsWith(`${address}.`) && name.endsWith(".json")).sort();
  } catch {
    return null;
  }
  for (const name of names.reverse()) {
    try {
      return JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch { /* not readable */ }
  }
  return null;
}

const TAIL = 524_288;

/** The conversation so far from an agent's log: the person's and the agent's words, latest last.
 *  Its first message is the brief (or an earlier handover) it started with: the backup gets its
 *  own. */
export function chatTail(log: string | null | undefined, n = 12, size = 12_000): string {
  let first = false;
  try { first = statSync(String(log)).size <= TAIL; } catch { first = false; }
  const out: string[] = [];
  for (const entry of logTail(log, TAIL)) {
    const fromThem = fromPerson(entry);
    const who = fromThem !== null ? "person" : "agent";
    if (fromThem !== null && first) { first = false; continue; }
    const words = fromThem ?? said(entry);
    if (words && words.trim()) out.push(`${who}: ${words.trim().slice(0, 2000)}`);
  }
  return out.slice(-n).join("\n\n").slice(-size);
}
