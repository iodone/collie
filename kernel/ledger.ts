// One append-only history of coordination facts. Pure: what keeps it is passed in, so the same
// rules run against a database, a list in a test, or anything else that can answer these four
// questions.

import { randomUUID } from "node:crypto";
import { pendingRequest } from "../protocol/invariants.mjs";

type Json = Record<string, any>;
export type Kind = "event" | "message" | "case" | "decision" | "request" | "receipt" | "delivery";
export type Entry = { seq: number; kind: Kind; payload: Json };

const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
export const ledgerId = id;

/** The identity a payload is known by: a Request's request_id, else its id. */
export const identityOf = (payload: Json): string | undefined => payload.request_id ?? payload.id;

/** What a history is kept in. An append is all of a batch or none of it. */
export type LedgerStore = {
  /** Every entry of one kind, oldest first, each payload as it was written. */
  read(kind: Kind): Json[];
  /** One entry by its identity, or null. */
  one(kind: Kind, id: string): Json | null;
  /** The event with this source and key, or null: an event's identity is what it is about. */
  eventOf(source: string, key: string): Json | null;
  /** Append a batch. A duplicate identity throws, and the history is left as it was. */
  append(entries: { kind: Kind; payload: Json }[]): void;
};

/** The history the service reads and writes. Every answer is read from the store, so a caller
 *  cannot change what is kept by holding on to one. */
export class Ledger {
  #store: LedgerStore;
  /** Where this history is kept, as a label: a coordinator job is told it, and the kernel never
   *  opens it. */
  readonly ref: string;

  constructor(store: LedgerStore, ref = "") {
    this.#store = store;
    this.ref = ref;
  }

  append(kind: Kind, payload: Json): Json {
    if (kind === "event") {
      const duplicate = this.#store.eventOf(String(payload.source ?? ""), String(payload.key ?? ""));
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

  get events(): Json[] { return this.latest("event"); }
  get messages(): Json[] { return this.latest("message"); }
  get cases(): Json[] { return this.latest("case"); }
  get decisions(): Json[] { return this.latest("decision"); }
  get requests(): Json[] { return this.latest("request"); }
  get receipts(): Json[] { return this.latest("receipt"); }
  get deliveries(): Json[] { return this.latest("delivery"); }

  pendingRequests(now: string = new Date().toISOString()): Json[] {
    const requests = this.requests;
    const replies = this.messages.filter((message) => message.type === "human.reply");
    return requests.filter((request) => pendingRequest(request, requests, replies, now));
  }
}
