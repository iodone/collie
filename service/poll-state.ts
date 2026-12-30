import type { Database } from "bun:sqlite";
import type { ObjectFacts } from "../kernel/input-shape.ts";
import { readPassState, writePassState } from "../plugins/state/pass-state.ts";

type Json = Record<string, any>;

/** One object a source has already reported: the version it was at, and what it looked like. */
export type SeenObject = { revision: string; facts: ObjectFacts; seen_at: string };

/** What one poll saw and wants remembered, once the pipeline has accepted the Message. */
export type Sighting = SeenObject & { objectId: string };

export type PollState = {
  version: 1;
  objects: Record<string, SeenObject>;
  /** The source's configured `since` that has already been used for its first poll. */
  since_applied?: string;
  /** What that one-time backfill reported as warnings (e.g. a truncated page list). */
  since_warnings?: string[];
};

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

/** What one source's poll saw, as the database holds it: that source's memo. */
export function readPollState(db: Database, source: string): PollState {
  const state = readPassState(db, "poll", source) as Partial<PollState>;
  return {
    version: 1,
    objects: state.objects ?? {},
    ...(typeof state.since_applied === "string" && state.since_applied ? { since_applied: state.since_applied } : {}),
    ...(Array.isArray(state.since_warnings) && state.since_warnings.length
      ? { since_warnings: state.since_warnings.map(String) }
      : {}),
  };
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
  writePassState(db, "poll", {
    version: 1,
    objects: state.objects,
    ...(state.since_applied ? { since_applied: state.since_applied } : {}),
    ...(state.since_warnings?.length ? { since_warnings: state.since_warnings } : {}),
  }, source);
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
