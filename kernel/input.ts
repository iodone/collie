import { laneKeyFor, objectKey } from "./input-shape.ts";

type Json = Record<string, any>;

export interface HumanInput {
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

/** The one envelope for a person's words: an input like any other. */
/** The input schema's title rule: one line, no braces, not starting with whitespace or `-`. A title
 *  is handed to `collie task add` as an argument, so a brace reads as a template and a leading dash
 *  as an option. Text that breaks the rule is replaced by the fallback, never rejected: the words
 *  themselves are the message. */
export const titleOf = (asked: string, fallback: string): string =>
  /^(?![\s-])[^{}\r\n]{1,80}$/.test(asked) ? asked : fallback;

export function humanInput(input: HumanInput): Json {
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
    space_candidates: [input.space],
    ...(input.repodir ? { repodir: input.repodir } : {}),
  };
}
