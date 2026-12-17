import { laneKeyFor, objectKey } from "./message-shape.ts";

type Json = Record<string, any>;

export interface HumanMessageInput {
  id: string;
  space: string;
  key: string;
  title: string;
  dataRef: string;
  dataDigest: string;
  at: string;
  repodir?: string;
  /** The body, as the words were received. The ledger keeps it with the envelope. */
  content?: string;
  /** The Task action the person asks for. The entry records it; the judge decides. */
  intent?: { kind?: string; task_ref?: string };
}

/** The one envelope for a person's words. It is a Message, never a synthetic Event. */
export function humanMessage(input: HumanMessageInput): Json {
  return {
    id: input.id,
    source: "human",
    key: input.key,
    object: { kind: "none", id: input.id },
    title: input.title,
    data_ref: input.dataRef,
    data_digest: input.dataDigest,
    ...(input.content === undefined ? {} : { content: input.content }),
    ...(input.intent ? { intent: input.intent } : {}),
    hops: 0,
    received_at: input.at,
    merge: {
      lane_key: laneKeyFor({ kind: "none", id: input.id }),
      object_key: objectKey({ kind: "none", id: input.id }),
      first_seen_at: input.at,
      occurrences: 1,
    },
    space_candidates: [input.space],
    ...(input.repodir ? { repodir: input.repodir } : {}),
  };
}
