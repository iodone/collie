import { createHash } from "node:crypto";

type Json = Record<string, any>;

export interface InputObject { kind: string; id: string; url?: string }
export interface InputRevision { kind: string; value: string; ref?: string }

/** What the source says about the object itself. `null` is "this source cannot know". */
export interface ObjectFacts {
  state?: string | null;
  author?: string | null;
  labels?: string[];
  draft?: boolean | null;
  assignees?: string[] | null;
  reviewers?: string[] | null;
  milestone?: string | null;
  merge_status?: string | null;
}

/** What changed this time; `"unknown"` is "this source knows and did not say". */
export type InputChange = { action: string; fields: string[] } | "unknown";

/** What an adapter knows. The key and the id are never declared: they are derived from these. */
export interface Input {
  source: string;
  type: string;
  object: InputObject;
  revision: InputRevision;
  space_candidates: string[];
  data_ref: string;
  data_digest: string;
  received_at: string;
  title?: string;
  repo?: Json;
  repodir?: string;
  hops?: number;
  facts?: ObjectFacts;
  change?: InputChange;
}

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * Identity is the object plus the version it is at. A per-delivery id is never an identity, so
 * the same object redelivered under a new delivery id is the same input.
 */
export function inputKey(object: InputObject, revision: InputRevision): string {
  return `${object.id}@${revision.value}`;
}

export function objectKey(object: InputObject): string {
  return `${object.kind}:${object.id}`;
}

/** The lane an input is judged in: one per object, never one per source or per delivery. */
export function laneKeyFor(object: InputObject): string {
  return `coordinator:${objectKey(object)}`;
}

/** The key a Decision's occurrence and a lane's snapshot are counted by; one owner for both. */
export function occurrenceKey(input: Json): string {
  return input?.merge?.object_key
    ?? `${input?.object?.kind ?? "none"}:${input?.object?.id ?? input?.id}`;
}

/** Two objects are the same when their kind and id are equal; nothing else about them counts. */
export function sameObject(
  a: { kind?: string; id?: string } | null | undefined,
  b: { kind?: string; id?: string } | null | undefined,
): boolean {
  return Boolean(a && b && a.kind === b.kind && a.id === b.id);
}

/**
 * The flat shape the Coordinator judges from, and the one owner of it: a field added to the input
 * reaches both the job and the schema instead of one of them.
 */
export function projectInput(input: Json): Json {
  const carried = (key: string): Json => (input[key] === undefined ? {} : { [key]: input[key] });
  return {
    ref: input.id, key: input.key, source: input.source, type: input.type, object: input.object,
    title: input.title, data_ref: input.data_ref, data_digest: input.data_digest,
    ...(input.reply ? { reply: input.reply } : {}),
    hops: input.hops ?? 0, received_at: input.received_at,
    lane_key: input.merge?.lane_key ?? `input:${input.id}`,
    object_key: occurrenceKey(input),
    occurrences: input.merge?.occurrences ?? 1,
    ...(input.space_candidates ? { space_candidates: input.space_candidates } : {}),
    ...(input.revision ? { revision: input.revision } : {}),
    // What the person asked for, and the repository they named: the judge sees both.
    ...(input.intent ? { intent: input.intent } : {}),
    ...(input.repodir ? { repodir: input.repodir } : {}),
    // What the source says about the object, and what changed this time: the Coordinator judges
    // from these, not from the body.
    ...carried("state"), ...carried("author"), ...carried("labels"), ...carried("draft"),
    ...carried("assignees"), ...carried("reviewers"), ...carried("milestone"),
    ...carried("merge_status"), ...carried("change"),
  };
}

/** Who said it: an external system, a person, or the task layer. The sender's own name stays in
 *  `source`; this is the class the pipeline treats it as. */
export const originOf = (payload: Json): "event" | "human" | "collie" =>
  payload?.source === "human" ? "human" : payload?.source === "collie" ? "collie" : "event";

/** What an input is about: a new claim, or the receipt of work already under way. Only the task
 *  layer's inputs are receipts. */
export const aboutOf = (payload: Json): "claim" | "receipt" => (originOf(payload) === "collie" ? "receipt" : "claim");

/** Where an input's body lives: the fact that carries it. The ledger holds the body, so an
 *  input points at the fact and says what the body's digest is. */
export const factRef = (kind: string, id: string): string => `collie:fact:${kind}:${id}`;

/** The fact a ref names, or null when it names none. */
export function parseFactRef(ref: string): { kind: string; id: string } | null {
  const found = /^collie:fact:([a-z]+):(\S+)$/.exec(String(ref ?? ""));
  return found ? { kind: found[1], id: found[2] } : null;
}

export function inputId(source: string, key: string): string {
  return `ev_${hash(`${source}:${key}`).slice(0, 16)}`;
}

/** Why an input cannot be identified, deduplicated or laned; null when it can. */
export function identityProblem(input: Json): string | null {
  const object = input?.object;
  const revision = input?.revision;
  if (!object || typeof object.kind !== "string" || !object.kind) return "input names no object kind";
  if (typeof object.id !== "string" || !object.id) return "input names no object id";
  if (!revision || typeof revision.kind !== "string" || !revision.kind) {
    return "input declares no revision kind: identity is the object plus its version";
  }
  if (typeof revision.value !== "string" || !revision.value) {
    return "input declares no revision value: identity is the object plus its version";
  }
  const key = inputKey(object, revision);
  if (input.key !== key) return `key must be ${key} (object id @ revision value), got ${String(input.key)}`;
  return null;
}

/** The one input shell every adapter fills. */
export function buildInput(input: Input): Json {
  const key = inputKey(input.object, input.revision);
  return {
    id: inputId(input.source, key),
    source: input.source,
    key,
    type: input.type,
    object: input.object,
    revision: input.revision,
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.repo === undefined ? {} : { repo: input.repo }),
    ...(input.repodir === undefined ? {} : { repodir: input.repodir }),
    ...(input.facts === undefined ? {} : { ...input.facts }),
    ...(input.change === undefined ? {} : { change: input.change }),
    data_ref: input.data_ref,
    data_digest: input.data_digest,
    ...(input.content === undefined ? {} : { content: input.content }),
    hops: input.hops ?? 0,
    received_at: input.received_at,
    merge: {
      lane_key: laneKeyFor(input.object),
      object_key: objectKey(input.object),
      first_seen_at: input.received_at,
      occurrences: 1,
    },
    space_candidates: input.space_candidates,
  };
}
