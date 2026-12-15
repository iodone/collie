import { checkEventAcceptable } from "../protocol/invariants.mjs";
import { laneKeyFor, objectKey } from "./message-shape.ts";

type Json = Record<string, any>;

export interface Dispatch {
  kind: "coordinator" | "record_only";
  laneKey: string;
  space: string | null;
  /** The Message being judged. External Event is one source; human input is another. */
  message: Json;
  /** Kept for external Event callers; human Messages need not carry it. */
  event?: Json;
}

interface Lane {
  event: Json;
  open: boolean;
  dispatch: Dispatch | null;
  decisionIds?: string[];
  /** Until when updates of this object only coalesce; one re-judgment is owed afterwards. */
  cooldown_until?: string;
  /** An update arrived while the lane was closed and inside its cooldown. */
  owed?: boolean;
}

/** The same identity arriving again. `drift` says the body differs from the first one. */
export type Ingested = {
  status: "accepted" | "merged" | "recorded" | "duplicate";
  event: Json;
  dispatches: Dispatch[];
  drift?: { digest: string; previous_digest: string };
};

function spaceFor(event: Json): string {
  const candidates = event.space_candidates ?? [];
  if (!candidates.length) throw new Error(`event ${event.id} has no space candidates`);
  // Multiple candidates resolve deterministically; the full candidate list stays on the Message.
  return candidates[0];
}

/**
 * Sources connect in; Ingress dedupes and merges. It never decides:
 * every event goes to the space's coordinator. There is no rule table.
 */
export class Ingress {
  readonly #events = new Map<string, Json>();
  readonly #lanes = new Map<string, Lane>();

  ingest(input: Json): Ingested {
    // judge() owns the verdict on what a Message may say and refuses before it calls here; what
    // Ingress needs from the same check is which kind of lane this Message gets, so it reads that
    // answer and never throws a verdict of its own.
    const { record_only: recordOnly } = checkEventAcceptable(input);
    const dedupeKey = `${input.source}:${input.key}`;
    const previous = this.#events.get(dedupeKey);
    if (previous) {
      // Identity is the object plus its version, so this is the same Message however it was
      // delivered. The first body stands; a body that differs is drift the pipeline reports.
      const drift = previous.data_digest !== input.data_digest
        ? { digest: input.data_digest, previous_digest: previous.data_digest }
        : undefined;
      return { status: "duplicate", event: previous, dispatches: [], ...(drift ? { drift } : {}) };
    }

    const kind = objectKey(input.object);
    const laneKey = laneKeyFor(input.object);
    const old = this.#lanes.get(laneKey);
    const occurrences = (old?.event.merge.occurrences ?? 0) + 1;
    const event: Json = {
      ...input,
      merge: {
        lane_key: laneKey,
        object_key: kind,
        first_seen_at: old?.event.merge.first_seen_at ?? input.received_at,
        occurrences,
      },
    };
    this.#events.set(dedupeKey, event);

    if (recordOnly) {
      const dispatch: Dispatch = {
        kind: "record_only", laneKey, space: spaceFor(input), message: event, event,
      };
      this.#lanes.set(laneKey, { event, open: old?.open ?? false, dispatch });
      return { status: "recorded", event, dispatches: [dispatch] };
    }

    if (old?.open) {
      // A judgment is in flight, so this update only refreshes the snapshot — and it is owed one
      // re-judgment once that judgment closes the lane.
      this.#lanes.set(laneKey, { ...old, event, owed: true });
      return { status: "merged", event, dispatches: [] };
    }

    // A lane that was just judged does not wake the Coordinator again for every update of the same
    // object: the updates coalesce, and one re-judgment is owed when the cooldown runs out.
    if (old?.cooldown_until && Date.parse(old.cooldown_until) > Date.parse(String(input.received_at ?? ""))) {
      this.#lanes.set(laneKey, { ...old, event, owed: true });
      return { status: "merged", event, dispatches: [] };
    }

    const dispatch: Dispatch = { kind: "coordinator", laneKey, space: spaceFor(input), message: event, event };
    this.#lanes.set(laneKey, { event, open: true, dispatch, cooldown_until: undefined, owed: false });
    return { status: "accepted", event, dispatches: [dispatch] };
  }

  snapshot(): Json {
    return {
      version: 1,
      events: [...this.#events.entries()],
      lanes: [...this.#lanes.entries()],
    };
  }

  restore(snapshot: Json): void {
    if (snapshot.version !== 1 || !Array.isArray(snapshot.events) || !Array.isArray(snapshot.lanes)) {
      throw new Error("invalid ingress snapshot");
    }
    this.#events.clear();
    this.#lanes.clear();
    for (const [key, event] of snapshot.events) this.#events.set(key, event);
    for (const [key, lane] of snapshot.lanes) this.#lanes.set(key, lane);
  }

  /** The latest representative is what a queued/running judgment should consume. */
  eventForLane(laneKey: string): Json {
    const lane = this.#lanes.get(laneKey);
    if (!lane) throw new Error(`unknown lane: ${laneKey}`);
    return lane.event;
  }

  bindDecision(laneKey: string, decisionId: string): void {
    const lane = this.#lanes.get(laneKey);
    if (!lane) throw new Error(`unknown lane: ${laneKey}`);
    lane.decisionIds = [...new Set([...(lane.decisionIds ?? []), decisionId])];
  }

  laneForDecision(decisionId: string): string | null {
    return [...this.#lanes.entries()].find(([, lane]) => lane.decisionIds?.includes(decisionId))?.[0] ?? null;
  }

  /** Completion closes only this lane; the next event starts a new judgment with history intact. */
  completeLane(laneKey: string, at?: string, cooldownMs = 0, owed = false): void {
    const lane = this.#lanes.get(laneKey);
    if (!lane) throw new Error(`unknown lane: ${laneKey}`);
    lane.open = false;
    lane.owed = owed;
    if (at && cooldownMs > 0) lane.cooldown_until = new Date(Date.parse(at) + cooldownMs).toISOString();
  }

  /**
   * Lanes whose cooldown has run out and that are owed one re-judgment: the object moved while the
   * lane was closed, and several updates have to become a single judgment.
   */
  dueLanes(at: string): { laneKey: string; event: Json; space: string }[] {
    const due: { laneKey: string; event: Json; space: string }[] = [];
    for (const [laneKey, lane] of this.#lanes) {
      if (lane.open || !lane.owed) continue;
      if (lane.cooldown_until && Date.parse(lane.cooldown_until) > Date.parse(at)) continue;
      lane.open = true;
      lane.owed = false;
      due.push({ laneKey, event: lane.event, space: spaceFor(lane.event) });
    }
    return due;
  }
}