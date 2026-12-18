import { checkInputAcceptable } from "../protocol/invariants.mjs";
import { laneKeyFor } from "./input-shape.ts";

type Json = Record<string, any>;

export interface Dispatch {
  kind: "coordinator" | "record_only";
  laneKey: string;
  space: string | null;
  /** The input being judged, whatever its source. */
  input: Json;
}

interface Lane {
  input: Json;
  open: boolean;
  dispatch: Dispatch | null;
  /** Until when updates of this object only coalesce; one re-judgment is owed afterwards. */
  cooldown_until?: string;
  /** An update arrived while the lane was closed and inside its cooldown. */
  owed?: boolean;
}

/** The same identity arriving again. `drift` says the body differs from the first one. */
export type Ingested = {
  status: "accepted" | "merged" | "recorded" | "duplicate";
  input: Json;
  dispatches: Dispatch[];
  drift?: { digest: string; previous_digest: string };
};

function spaceFor(input: Json): string {
  const candidates = input.space_candidates ?? [];
  if (!candidates.length) throw new Error(`input ${input.id} has no space candidates`);
  // Multiple candidates resolve deterministically; the full candidate list stays on the input.
  return candidates[0];
}

/**
 * Sources connect in; Ingress dedupes and merges. It never decides:
 * every input goes to the space's coordinator. There is no rule table.
 */
export class Ingress {
  readonly #lanes = new Map<string, Lane>();
  readonly #known: (source: string, key: string) => Json | null;

  /** `known` answers whether this source already delivered this key, and with what body: the
   *  ledger's own facts, so nothing here keeps a second copy of them. */
  constructor(known: (source: string, key: string) => Json | null) {
    this.#known = known;
  }

  ingest(input: Json): Ingested {
    // judge() owns the verdict on what an input may say and refuses before it calls here; what
    // Ingress needs from the same check is which kind of lane this input gets, so it reads that
    // answer and never throws a verdict of its own.
    const { record_only: recordOnly } = checkInputAcceptable(input);
    const previous = this.#known(String(input.source ?? ""), String(input.key ?? ""));
    if (previous) {
      // Identity is the object plus its version, so this is the same input however it was
      // delivered. The first body stands; a body that differs is drift the pipeline reports.
      const drift = previous.data_digest !== input.data_digest
        ? { digest: input.data_digest, previous_digest: previous.data_digest }
        : undefined;
      return { status: "duplicate", input: previous, dispatches: [], ...(drift ? { drift } : {}) };
    }

    const laneKey = laneKeyFor(input.object);
    const old = this.#lanes.get(laneKey);

    if (recordOnly) {
      const dispatch: Dispatch = { kind: "record_only", laneKey, space: spaceFor(input), input };
      this.#lanes.set(laneKey, { input, open: old?.open ?? false, dispatch });
      return { status: "recorded", input, dispatches: [dispatch] };
    }

    if (old?.open) {
      // A judgment is in flight, so this update only refreshes the lane — and it is owed one
      // re-judgment once that judgment closes the lane.
      this.#lanes.set(laneKey, { ...old, input, owed: true });
      return { status: "merged", input, dispatches: [] };
    }

    // A lane that was just judged does not wake the Coordinator again for every update of the same
    // object: the updates coalesce, and one re-judgment is owed when the cooldown runs out.
    if (old?.cooldown_until && Date.parse(old.cooldown_until) > Date.parse(String(input.received_at ?? ""))) {
      this.#lanes.set(laneKey, { ...old, input, owed: true });
      return { status: "merged", input, dispatches: [] };
    }

    const dispatch: Dispatch = { kind: "coordinator", laneKey, space: spaceFor(input), input };
    this.#lanes.set(laneKey, { input, open: true, dispatch, cooldown_until: undefined, owed: false });
    return { status: "accepted", input, dispatches: [dispatch] };
  }

  snapshot(): Json {
    return { version: 1, lanes: [...this.#lanes.entries()] };
  }

  restore(snapshot: Json): void {
    if (snapshot.version !== 1 || !Array.isArray(snapshot.lanes)) throw new Error("invalid ingress snapshot");
    this.#lanes.clear();
    for (const [key, lane] of snapshot.lanes) this.#lanes.set(key, lane);
  }

  /** The latest representative is what a queued/running judgment should consume. */
  inputForLane(laneKey: string): Json {
    const lane = this.#lanes.get(laneKey);
    if (!lane) throw new Error(`unknown lane: ${laneKey}`);
    return lane.input;
  }

  /** Completion closes only this lane; the next input starts a new judgment with history intact. */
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
  dueLanes(at: string): { laneKey: string; input: Json; space: string }[] {
    const due: { laneKey: string; input: Json; space: string }[] = [];
    for (const [laneKey, lane] of this.#lanes) {
      if (lane.open || !lane.owed) continue;
      if (lane.cooldown_until && Date.parse(lane.cooldown_until) > Date.parse(at)) continue;
      lane.open = true;
      lane.owed = false;
      due.push({ laneKey, input: lane.input, space: spaceFor(lane.input) });
    }
    return due;
  }
}
