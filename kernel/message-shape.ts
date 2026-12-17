import { createHash } from "node:crypto";

type Json = Record<string, any>;

export interface MessageObject { kind: string; id: string; url?: string }
export interface MessageRevision { kind: string; value: string; ref?: string }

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
export type MessageChange = { action: string; fields: string[] } | "unknown";

/** What an adapter knows. The key and the id are never declared: they are derived from these. */
export interface MessageInput {
  source: string;
  type: string;
  object: MessageObject;
  revision: MessageRevision;
  space_candidates: string[];
  data_ref: string;
  data_digest: string;
  received_at: string;
  title?: string;
  repo?: Json;
  repodir?: string;
  hops?: number;
  facts?: ObjectFacts;
  change?: MessageChange;
}

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * Identity is the object plus the version it is at. A per-delivery id is never an identity, so
 * the same object redelivered under a new delivery id is the same Message.
 */
export function messageKey(object: MessageObject, revision: MessageRevision): string {
  return `${object.id}@${revision.value}`;
}

export function objectKey(object: MessageObject): string {
  return `${object.kind}:${object.id}`;
}

/** The lane a Message is judged in: one per object, never one per source or per delivery. */
export function laneKeyFor(object: MessageObject): string {
  return `coordinator:${objectKey(object)}`;
}

/** The key a Decision's occurrence and a lane's snapshot are counted by; one owner for both. */
export function occurrenceKey(message: Json): string {
  return message?.merge?.object_key
    ?? `${message?.object?.kind ?? "none"}:${message?.object?.id ?? message?.id}`;
}

/** Two objects are the same when their kind and id are equal; nothing else about them counts. */
export function sameObject(
  a: { kind?: string; id?: string } | null | undefined,
  b: { kind?: string; id?: string } | null | undefined,
): boolean {
  return Boolean(a && b && a.kind === b.kind && a.id === b.id);
}

/**
 * The Case view of a Message: the flat shape the Coordinator judges from and the Case schema
 * validates. One owner, so a field added to the Message reaches both instead of one of them.
 */
export function projectMessage(message: Json): Json {
  const carried = (key: string): Json => (message[key] === undefined ? {} : { [key]: message[key] });
  return {
    ref: message.id, key: message.key, source: message.source, type: message.type, object: message.object,
    title: message.title, data_ref: message.data_ref, data_digest: message.data_digest,
    ...(message.reply ? { reply: message.reply } : {}),
    hops: message.hops ?? 0, received_at: message.received_at,
    lane_key: message.merge?.lane_key ?? `message:${message.id}`,
    object_key: occurrenceKey(message),
    occurrences: message.merge?.occurrences ?? 1,
    ...(message.space_candidates ? { space_candidates: message.space_candidates } : {}),
    ...(message.revision ? { revision: message.revision } : {}),
    // What the person asked for, and the repository they named: the judge sees both.
    ...(message.intent ? { intent: message.intent } : {}),
    ...(message.repodir ? { repodir: message.repodir } : {}),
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

/** Where a Message's body lives: the fact that carries it. The ledger holds the body, so a
 *  Message points at the fact and says what the body's digest is. */
export const factRef = (kind: string, id: string): string => `collie:fact:${kind}:${id}`;

/** The fact a ref names, or null when it names none. */
export function parseFactRef(ref: string): { kind: string; id: string } | null {
  const found = /^collie:fact:([a-z]+):(\S+)$/.exec(String(ref ?? ""));
  return found ? { kind: found[1], id: found[2] } : null;
}

export function messageId(source: string, key: string): string {
  return `ev_${hash(`${source}:${key}`).slice(0, 16)}`;
}

/** Why a Message cannot be identified, deduplicated or laned; null when it can. */
export function identityProblem(message: Json): string | null {
  const object = message?.object;
  const revision = message?.revision;
  if (!object || typeof object.kind !== "string" || !object.kind) return "message names no object kind";
  if (typeof object.id !== "string" || !object.id) return "message names no object id";
  if (!revision || typeof revision.kind !== "string" || !revision.kind) {
    return "message declares no revision kind: identity is the object plus its version";
  }
  if (typeof revision.value !== "string" || !revision.value) {
    return "message declares no revision value: identity is the object plus its version";
  }
  const key = messageKey(object, revision);
  if (message.key !== key) return `key must be ${key} (object id @ revision value), got ${String(message.key)}`;
  return null;
}

/** The one Message shell every adapter fills. */
export function buildMessage(input: MessageInput): Json {
  const key = messageKey(input.object, input.revision);
  return {
    id: messageId(input.source, key),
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
