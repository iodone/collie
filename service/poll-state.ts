import type { Database } from "bun:sqlite";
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

/** Record what a poll saw; only sightings the caller passes in are written. */
export function rememberSightings(state: PollState, sightings: Sighting[]): void {
  for (const sighting of sightings) {
    const { objectId, ...seen } = sighting;
    state.objects[objectId] = seen;
  }
}

/** What one source's poll saw, as the database holds it: one row per object. */
export function readPollState(db: Database, source: string): PollState {
  const rows = db.query("SELECT key, value FROM pass_state WHERE pass = 'poll' AND scope = ?").all(source) as { key: string; value: string }[];
  return { version: 1, objects: Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.value)])) };
}

/** What one source's poll saw, replaced: the objects it stopped reporting go with the eviction. */
export function writePollState(db: Database, source: string, state: PollState): void {
  const objects = Object.entries(state.objects);
  if (objects.length > MAX_OBJECTS) {
    // Evict by oldest sighting: seen_at moves on every sighting, so this drops what the source
    // stopped reporting rather than what it has been reporting unchanged.
    objects.sort((a, b) => String(b[1].seen_at).localeCompare(String(a[1].seen_at)));
    state.objects = Object.fromEntries(objects.slice(0, MAX_OBJECTS));
  }
  db.transaction(() => {
    db.run("DELETE FROM pass_state WHERE pass = 'poll' AND scope = ?", source);
    const insert = db.query("INSERT INTO pass_state (pass, scope, key, value, at) VALUES ('poll', ?, ?, ?, ?)");
    for (const [key, seen] of Object.entries(state.objects)) insert.run(source, key, JSON.stringify(seen), new Date().toISOString());
  })();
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
