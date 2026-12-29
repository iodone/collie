// One append-only history of coordination facts. Pure: what keeps it is passed in, so the same
// rules run against a database, a list in a test, or anything else that can answer these four
// questions.

import { randomUUID } from "node:crypto";
import { askOf, pendingAsk } from "../protocol/invariants.mjs";
import { aboutOf, occurrenceKey, originOf, parseFactRef } from "./input-shape.ts";

type Json = Record<string, any>;
export type Kind = "input" | "decision" | "delivery" | "context";
export type Entry = { seq: number; kind: Kind; payload: Json };

const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
export const ledgerId = id;

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** What an input's body says. A receipt is an input whose body is the task layer's report. */
const bodyOf = (payload: Json): Json => {
  if (typeof payload.content !== "string") return payload;
  try { return JSON.parse(payload.content) as Json; } catch { return payload; }
};
/** The receipt an input carries, or null when it carries none. */
export const receiptOf = (payload: Json): Json | null => (aboutOf(payload) === "receipt" ? bodyOf(payload) : null);

/** The identity a payload is known by. */
export const identityOf = (payload: Json): string | undefined => payload.id;

/** What a fact points at, by kind: the fact it continues or answers. */
export const pointsAtOf = (kind: Kind, payload: Json): string | null => text(
  kind === "decision" ? payload.input_ref
    : kind === "delivery" ? payload.decision_ref
    : receiptOf(payload)?.decision_ref ?? null,
);

/** The Task a fact is about, by kind. */
export const taskRefOf = (kind: Kind, payload: Json): string | null => text(
  kind === "decision" ? payload.run?.task_ref
    : receiptOf(payload)?.task?.id ?? null,
);

/** When a fact happened, by kind: the column the database indexes it by. */
const atOf = (kind: Kind, payload: Json): string | null => text(
  kind === "decision" ? payload.decided_at
    : kind === "delivery" ? payload.delivered_at
    : kind === "context" ? payload.created_at
    : payload.received_at,
);

/** What a history is kept in. An append is all of a batch or none of it. */
export type LedgerStore = {
  /** Every entry of one kind, oldest first, each payload as it was written. */
  read(kind: Kind): Json[];
  /** One entry by its identity, or null. */
  one(kind: Kind, id: string): Json | null;
  /** The input an external source delivered under this key, or null: its identity is what it is about. */
  inputOf(source: string, key: string): Json | null;
  /** The entries of one kind about one Task, oldest first. A store that cannot answer this says so
   *  by not having the method, and the history is filtered instead. */
  byTask?(kind: Kind, taskRef: string): Json[];
  /** The entries of one kind that point at this fact, oldest first. */
  pointingAt?(kind: Kind, ref: string): Json[];
  /** The entries of one kind of this type, oldest first. */
  ofType?(kind: Kind, type: string): Json[];
  /** The entries of one kind with this key, oldest first. */
  byKey?(kind: Kind, key: string): Json[];
  /** The entries of one kind that carry a reply, oldest first. */
  withReply?(kind: Kind): Json[];
  /** The entries of one kind that are about this, oldest first. */
  ofAbout?(kind: Kind, about: string): Json[];
  /** The entries of one kind that bind a Task or are named by `ids`, oldest first. */
  taskBoundOr?(kind: Kind, ids: string[]): Json[];
  /** The Decisions whose body carries an ask action, oldest first. A superset is enough: the
   *  history still asks which of them really ask. */
  asking?(): Json[];
  /** The refs that entries of one kind supersede. */
  superseding?(kind: Kind): string[];
  /** The entries of one kind named by `ids`, oldest first. */
  allOf?(kind: Kind, ids: string[]): Json[];
  /** The entries of one kind that replace this fact, oldest first. */
  supersededBy?(kind: Kind, ref: string): Json[];
  /** The entries of one kind about this object, oldest first. */
  ofObjectKey?(kind: Kind, objectKey: string): Json[];
  /** The entries of one kind at or after this moment, oldest first. */
  since?(kind: Kind, at: string): Json[];
  /** The last `limit` entries of one kind in a Space, newest first. */
  recentInSpace?(kind: Kind, space: string, limit: number): Json[];
  /** How many entries of one kind there are. */
  count?(kind: Kind): number;
  /** Append a batch. A duplicate identity throws, and the history is left as it was. */
  append(entries: { kind: Kind; payload: Json }[]): void;
};

/** The history the service reads and writes. Every answer is read from the store, so a caller
 *  cannot change what is kept by holding on to one. */
export class Ledger {
  #store: LedgerStore;
  /** Where this history is kept, as a label: a assistant job is told it, and the kernel never
   *  opens it. */
  readonly ref: string;

  constructor(store: LedgerStore, ref = "") {
    this.#store = store;
    this.ref = ref;
  }

  /** The input an external source already delivered under this key, or null. */
  inputOf(source: string, key: string): Json | null {
    return this.#store.inputOf(source, key);
  }

  append(kind: Kind, payload: Json): Json {
    // An input from an external system is known by what it is about: a redelivery is the same
    // input, whatever delivery it came in on. A person's or the task layer's input is known by id.
    if (kind === "input" && originOf(payload) === "event") {
      const duplicate = this.#store.inputOf(String(payload.source ?? ""), String(payload.key ?? ""));
      if (duplicate) {
        if (duplicate.data_digest !== payload.data_digest) throw new Error("event key reused with different content");
        return duplicate;
      }
    }
    return this.appendMany([{ kind, payload }])[0];
  }

  appendMany(entries: { kind: Kind; payload: Json }[]): Json[] {
    if (!entries.length) return [];
    this.#store.append(entries);
    return entries.map((entry) => structuredClone(entry.payload));
  }

  /** The entries of one kind. A history never holds one identity twice, so this is its history. */
  latest<T extends Json = Json>(kind: Kind): T[] {
    return this.#store.read(kind) as T[];
  }

  history<T extends Json = Json>(kind: Kind): T[] {
    return this.#store.read(kind) as T[];
  }

  /** One fact by its identity, or null: what a caller asks for when it already knows which. */
  factOf(kind: Kind, id: string): Json | null {
    return this.#store.one(kind, id);
  }

  get inputs(): Json[] { return this.latest("input"); }

  /** The task layer's reports: the inputs about a receipt, as the receipts they carry. A projection
   *  over the inputs, not a kind of its own. */
  get receipts(): Json[] {
    return this.ofAbout("input", "receipt").map((input) => receiptOf(input)!);
  }
  get cases(): Json[] { return this.latest("case"); }
  get decisions(): Json[] { return this.latest("decision"); }
  /** The Decisions that ask the person something: a projection over the decisions, not a kind. */
  get asks(): Json[] {
    return this.#store.asking?.().filter((decision) => askOf(decision) !== null)
      ?? this.decisions.filter((decision) => askOf(decision) !== null);
  }
  get deliveries(): Json[] { return this.latest("delivery"); }

  /** The entries of one kind that bind a Task or are named by `ids`, oldest first: what a queue
   *  projection reads, so that it never reads a whole kind. */
  taskBoundOr(kind: Kind, ids: string[]): Json[] {
    const wanted = new Set(ids);
    return this.#store.taskBoundOr?.(kind, ids)
      ?? this.read(kind).filter((entry) => taskRefOf(kind, entry) !== null || wanted.has(entry.id));
  }

  /** The refs that entries of one kind replace: what a projection drops as superseded. */
  superseding(kind: Kind): string[] {
    return this.#store.superseding?.(kind)
      ?? this.read(kind).map((entry) => text(entry.supersedes_ref)).filter((ref): ref is string => ref !== null);
  }

  /** The entries of one kind named by `ids`, oldest first: one read instead of one per id. */
  allOf(kind: Kind, ids: string[]): Json[] {
    if (!ids.length) return [];
    const wanted = new Set(ids);
    return this.#store.allOf?.(kind, ids) ?? this.read(kind).filter((entry) => wanted.has(entry.id));
  }

  /** The entries of one kind about one Task, oldest first: a Task's own history. */
  ofTask(kind: Kind, taskRef: string): Json[] {
    return this.#store.byTask?.(kind, taskRef) ?? this.read(kind).filter((entry) => taskRefOf(kind, entry) === taskRef);
  }

  /** The entries of one kind that point at this fact, oldest first: what answers it. */
  pointingAt(kind: Kind, ref: string): Json[] {
    return this.#store.pointingAt?.(kind, ref) ?? this.read(kind).filter((entry) => pointsAtOf(kind, entry) === ref);
  }

  /** The entries of one kind of this type, oldest first. */
  ofType(kind: Kind, type: string): Json[] {
    return this.#store.ofType?.(kind, type) ?? this.read(kind).filter((entry) => entry.type === type);
  }

  /** The entries of one kind with this key, oldest first: what an idempotent entry looks itself up by. */
  byKey(kind: Kind, key: string): Json[] {
    return this.#store.byKey?.(kind, key) ?? this.read(kind).filter((entry) => entry.key === key);
  }

  /** The entries of one kind that carry a reply, oldest first. */
  withReply(kind: Kind): Json[] {
    return this.#store.withReply?.(kind) ?? this.read(kind).filter((entry) => entry.reply);
  }

  /** The entries of one kind that are about this, oldest first: the task layer's receipts are the
   *  inputs about a receipt. */
  ofAbout(kind: Kind, about: string): Json[] {
    return this.#store.ofAbout?.(kind, about) ?? this.read(kind).filter((entry) => aboutOf(entry) === about);
  }

  /** The entries of one kind that replace this fact, oldest first: the chain a supersession walks. */
  supersededBy(kind: Kind, ref: string): Json[] {
    return this.#store.supersededBy?.(kind, ref) ?? this.read(kind).filter((entry) => text(entry.supersedes_ref) === ref);
  }

  /** The entries of one kind about this object, oldest first. */
  ofObjectKey(kind: Kind, objectKey: string): Json[] {
    return this.#store.ofObjectKey?.(kind, objectKey)
      ?? this.read(kind).filter((entry) => (kind === "decision" ? entry.occurrence?.object_key : kind === "input" ? occurrenceKey(entry) : null) === objectKey);
  }

  /** The entries of one kind at or after this moment, oldest first: what a window counts. */
  since(kind: Kind, at: string): Json[] {
    return this.#store.since?.(kind, at) ?? this.read(kind).filter((entry) => String(atOf(kind, entry) ?? "") >= at);
  }

  /** The last `limit` entries of one kind in a Space, newest first. */
  recentInSpace(kind: Kind, space: string, limit: number): Json[] {
    return this.#store.recentInSpace?.(kind, space, limit)
      ?? this.read(kind).filter((entry) => entry.space === space).slice(-limit).reverse();
  }

  /** How many entries of one kind there are. */
  count(kind: Kind): number {
    return this.#store.count?.(kind) ?? this.read(kind).length;
  }

  /** The immutable payload a context_ref names, or null when it names none or is not a context. */
  contextOf(ref: unknown): Json | null {
    if (typeof ref !== "string" || !ref) return null;
    const named = parseFactRef(ref);
    return named?.kind === "context" ? this.factOf("context", named.id) : null;
  }

  /** The asks still waiting for an answer at this moment; moot asks are no longer pending. */
  pendingAsks(now: string = new Date().toISOString(), options: Json = {}): Json[] {
    const asks = this.asks;
    if (!asks.length) return [];
    const replies = this.withReply("input");
    const tasks = Array.isArray(options.tasks) ? options.tasks : [];
    let facts: { inputs: Json[]; deliveries: Json[]; decisions: Json[] } | null = null;
    const objectFacts = () => (facts ??= {
      inputs: options.inputs ?? this.inputs,
      deliveries: options.deliveries ?? this.deliveries,
      decisions: options.decisions ?? this.decisions,
    });
    return asks.filter((ask) => {
      const question = askOf(ask);
      const context = this.contextOf(question?.context_ref);
      const loaded = facts ?? (question?.context_ref || question?.task_ref ? objectFacts() : null);
      return pendingAsk(ask, asks, replies, now, {
        tasks,
        inputs: loaded?.inputs ?? [],
        deliveries: loaded?.deliveries ?? [],
        decisions: loaded?.decisions ?? [],
        context,
        taskObjects: options.taskObjects ?? {},
      });
    });
  }
}
