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
  assignees?: string[];
  reviewers?: string[];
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
  attachments?: Json[];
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
    ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    ...(input.repodir === undefined ? {} : { repodir: input.repodir }),
    ...(input.facts === undefined ? {} : { ...input.facts }),
    ...(input.change === undefined ? {} : { change: input.change }),
    data_ref: input.data_ref,
    data_digest: input.data_digest,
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
