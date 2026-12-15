import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ObjectFacts } from "../kernel/message-shape.ts";

type Json = Record<string, any>;

/** One object a source has already reported: the version it was at, and what it looked like. */
export type SeenObject = { revision: string; facts: ObjectFacts; seen_at: string };

/** What one poll saw and wants remembered, once the pipeline has accepted the Message. */
export type Sighting = SeenObject & { objectId: string };

export type PollState = { version: 1; objects: Record<string, SeenObject> };

/** Bounded: a source that reads thousands of objects must not grow this file without limit. */
const MAX_OBJECTS = 2_000;

const empty = (): PollState => ({ version: 1, objects: {} });

export function pollStatePath(stateDir: string, source: string): string {
  // Hashed, not sanitised: `a.b`, `a/b` and `a_b` are three sources and must not share one memory.
  const name = createHash("sha256").update(source).digest("hex").slice(0, 16);
  return join(stateDir, "poll-state", `${name}.json`);
}

/** Record what a poll saw; only sightings the caller passes in are written. */
export function rememberSightings(state: PollState, sightings: Sighting[]): void {
  for (const sighting of sightings) {
    const { objectId, ...seen } = sighting;
    state.objects[objectId] = seen;
  }
}

export function readPollState(stateDir: string, source: string): PollState {
  const path = pollStatePath(stateDir, source);
  if (!existsSync(path)) return empty();
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (saved?.version !== 1 || typeof saved.objects !== "object" || saved.objects === null) return empty();
    return { version: 1, objects: saved.objects as Record<string, SeenObject> };
  } catch {
    // A state file that cannot be read is treated as absent: the next poll reports every object as
    // opened, which is a wrong `change` and nothing worse — the Messages themselves are deduped by
    // identity, so nothing is re-judged.
    return empty();
  }
}

export function writePollState(stateDir: string, source: string, state: PollState): void {
  const path = pollStatePath(stateDir, source);
  const objects = Object.entries(state.objects);
  if (objects.length > MAX_OBJECTS) {
    // Evict by oldest sighting: seen_at moves on every sighting, so this drops what the source
    // stopped reporting rather than what it has been reporting unchanged.
    objects.sort((a, b) => String(b[1].seen_at).localeCompare(String(a[1].seen_at)));
    state.objects = Object.fromEntries(objects.slice(0, MAX_OBJECTS));
  }
  mkdirSync(join(stateDir, "poll-state"), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  renameSync(temporary, path);
}

/** The fields whose value differs between two sightings of one object. */
export function changedFields(before: ObjectFacts | undefined, after: ObjectFacts): string[] {
  if (!before) return [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const fields: string[] = [];
  for (const key of keys) {
    const left = (before as Json)[key] ?? null;
    const right = (after as Json)[key] ?? null;
    if (JSON.stringify(left) !== JSON.stringify(right)) fields.push(key);
  }
  return fields.sort();
}
