import { checkEventAcceptable } from "../protocol/invariants.mjs";
import { identityProblem } from "./message-shape.ts";
import { IngressConflict, type Dispatch } from "./ingress.ts";

type Json = Record<string, any>;

/** What Ingress answers with. The pipeline owns the order; Ingress owns the lane state. */
export type Ingest = (message: Json) => {
  status: "accepted" | "merged" | "recorded" | "duplicate";
  event: Json;
  dispatches: Dispatch[];
};

export type Verdict =
  | { stage: "validate"; verdict: "refused"; reasons: string[] }
  | { stage: "lane"; verdict: "duplicate" | "merged"; message: Json }
  | { stage: "lane"; verdict: "conflict"; message: Json; reason: string }
  | { stage: "lane"; verdict: "recorded"; message: Json; dispatch: Dispatch }
  | { stage: "attribute"; verdict: "ask"; message: Json; dispatch: Dispatch; candidates: string[] }
  | { stage: "coordinate"; verdict: "judge"; message: Json; dispatch: Dispatch };

/** More than one candidate Space is never resolved by taking the first. */
export function needsSpaceChoice(message: Json): boolean {
  return (message?.space_candidates?.length ?? 0) > 1;
}

/**
 * The one judgment order every source goes through: validate, attribute, lane, coordinate.
 * It reads the internal Message and never the adapter that produced it, and it returns a
 * verdict — the service turns a verdict into ledger facts, notifications and execution.
 */
export function judge(message: Json, ingest: Ingest): Verdict {
  const identity = identityProblem(message);
  if (identity) return { stage: "validate", verdict: "refused", reasons: [identity] };
  const acceptable = checkEventAcceptable(message);
  if (!acceptable.ok) return { stage: "validate", verdict: "refused", reasons: acceptable.reasons };

  let ingested;
  try {
    ingested = ingest(message);
  } catch (error) {
    // The same identity arriving with different content is a conflict, never a second Case.
    if (error instanceof IngressConflict) return { stage: "lane", verdict: "conflict", message, reason: error.message };
    throw error;
  }
  if (ingested.status === "duplicate" || ingested.status === "merged") {
    return { stage: "lane", verdict: ingested.status, message: ingested.event };
  }
  const dispatch = ingested.dispatches[0];
  if (!dispatch) throw new Error("ingest accepted a message without a dispatch");
  if (dispatch.kind === "record_only") return { stage: "lane", verdict: "recorded", message: dispatch.event, dispatch };
  if (needsSpaceChoice(message)) {
    return { stage: "attribute", verdict: "ask", message: dispatch.event, dispatch, candidates: message.space_candidates };
  }
  return { stage: "coordinate", verdict: "judge", message: dispatch.event, dispatch };
}
