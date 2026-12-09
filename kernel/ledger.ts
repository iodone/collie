import { randomUUID } from "node:crypto";
import { pendingRequest } from "../protocol/invariants.mjs";

type Json = Record<string, any>;
export type Entry = { seq: number; kind: "event" | "message" | "case" | "decision" | "request" | "receipt" | "delivery"; payload: Json };

const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
export const ledgerId = id;

/** One append-only history; all indexes are derived, never separately written. Pure: what keeps it
 *  is passed in, and it is handed the whole history after every append that stuck. */
export class Ledger {
  #entries: Entry[] = [];
  #sequences = new Map<string, number>();
  #persist: (entries: Entry[]) => void;
  /** Where this history is kept, as a label: a coordinator job is told it, and the kernel never
   *  opens it. */
  readonly ref: string;

  constructor(entries: Entry[] = [], persist: (entries: Entry[]) => void = () => {}, ref = "") {
    this.#entries = entries;
    this.#persist = persist;
    this.ref = ref;
    for (const entry of entries) {
      const identity = entry.payload.request_id ?? entry.payload.id;
      if (identity) this.#sequences.set(identity, entry.seq);
    }
  }

  #write(): void {
    this.#persist(this.#entries);
  }

  append(kind: Entry["kind"], payload: Json): Json {
    if (kind === "event") {
      const duplicate = this.events.find((event) => event.source === payload.source && event.key === payload.key);
      if (duplicate) {
        if (duplicate.data_digest !== payload.data_digest) throw new Error("event key reused with different content");
        return duplicate;
      }
    }
    return this.appendMany([{ kind, payload }])[0];
  }

  appendMany(entries: { kind: Entry["kind"]; payload: Json }[]): Json[] {
    if (!entries.length) return [];
    const previousLength = this.#entries.length;
    const previousSequences = new Map(this.#sequences);
    try {
      for (const { kind, payload } of entries) {
        const identity = payload.request_id ?? payload.id;
        if (identity && this.#sequences.has(identity)) throw new Error(`duplicate ${kind} id: ${identity}`);
        const entry = { seq: this.#entries.length + 1, kind, payload: structuredClone(payload) };
        this.#entries.push(entry);
        if (identity) this.#sequences.set(identity, entry.seq);
      }
      this.#write();
      return entries.map((entry) => structuredClone(entry.payload));
    } catch (error) {
      this.#entries.length = previousLength;
      this.#sequences = previousSequences;
      throw error;
    }
  }

  latest<T extends Json = Json>(kind: Entry["kind"]): T[] {
    const facts = new Map<string, T>();
    for (const entry of this.#entries) {
      if (entry.kind === kind) {
        facts.set(entry.payload.request_id ?? entry.payload.id ?? String(entry.seq), structuredClone(entry.payload));
      }
    }
    return [...facts.values()];
  }

  history<T extends Json = Json>(kind: Entry["kind"]): T[] {
    return this.#entries.filter((entry) => entry.kind === kind).map((entry) => structuredClone(entry.payload));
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
