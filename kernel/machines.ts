// What sync says about a machine: the states the install program reports, the verdict over them,
// the version of what a machine installs, and the words a person reads. Pure.

import { createHash } from "node:crypto";
import { basename } from "node:path";

export type Json = Record<string, any>;

/** The states that are not a problem: the file is there as this machine has it, it was just put
 *  there, or it is that machine's own (a link, or a copy it made itself). */
export const OK = new Set(["current", "installed", "own copy"]);

/** A machine's answer: what it found for each file, and what its stamp says. */
export type Answer = { files?: Record<string, string>; stamp?: Json; bun?: string; os?: string; home?: string };

/** A machine's verdict: current, drift (the details say which file and why) or failed. */
export function verdict(answer: Answer): { state: "current" | "drift" | "failed"; details: string[] } {
  const bad = Object.entries(answer.files ?? {}).filter(([, state]) => !OK.has(state));
  if (!bad.length) return { state: "current", details: [] };
  const details = bad
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([path, state]) => `${basename(path)}: ${state}`);
  return { state: bad.some(([, state]) => state.startsWith("failed")) ? "failed" : "drift", details };
}

/** The version of what sync installs: the same files, modes and links give the same 12 hex. */
export function version(files: { path: string; sha: string; mode: number }[], links: { path: string; target: string }[] = []): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) hash.update(`${file.path} ${file.sha} ${file.mode}\n`);
  for (const link of links) hash.update(`${link.path} -> ${link.target}\n`);
  return hash.digest("hex").slice(0, 12);
}

/** What `collie machines sync` prints: a line per machine, its details under it. */
export function syncText(rows: Json[], version: string): string {
  if (!rows.length) return "No other machines connected here.";
  const lines = [`Tools here: version ${version}.`];
  for (const row of rows) {
    const word = { current: "current", drift: "out of date", failed: "failed", unreachable: "can't reach" }[row.state as string] ?? row.state;
    const more = row.changed?.length ? ` (updated ${row.changed.length} file(s))` : "";
    lines.push(`  ${row.machine}: ${word}${more}`, ...(row.details ?? []).map((detail: string) => `      ${detail}`));
  }
  return lines.join("\n");
}

/** Which machines need the tools now: a round after the tools here changed (once they have stayed
 *  put for `debounce`), a machine that just connected, and one whose last try is older than
 *  `retry`. `state` is what .machines.json then holds. */
export function syncDue(state: Json, input: {
  machines: { name: string; state?: string }[]; version: string; now: number; debounce: number; retry: number;
}): { state: Json; due: string[] } {
  const next: Json = { ...state, machines: { ...(state.machines ?? {}) } };
  if (next.seen !== input.version) {
    next.seen = input.version;
    next.seen_at = input.now;
  }
  const stable = input.now - (next.seen_at ?? 0) >= input.debounce;
  const due: string[] = [];
  for (const machine of input.machines) {
    const entry: Json = { ...(next.machines[machine.name] ?? {}) };
    const was = entry.link;
    entry.link = machine.state;
    next.machines[machine.name] = entry;
    if (machine.state !== "connected" || !stable) continue;
    const needs = entry.synced !== input.version
      && (was !== "connected" || entry.synced_try !== input.version || input.now - (entry.at ?? 0) >= input.retry);
    if (!needs) continue;
    due.push(machine.name);
    entry.synced_try = input.version;
    entry.at = input.now;
  }
  return { state: next, due };
}
