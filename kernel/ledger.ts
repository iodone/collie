import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { pendingRequest } from "../protocol/invariants.mjs";

type Json = Record<string, any>;
type Entry = { seq: number; kind: "event" | "message" | "case" | "decision" | "request" | "receipt" | "delivery" | "dismissal"; payload: Json };

const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
export const ledgerId = id;

/** One atomic document holds the append-only history; all indexes are derived, never separately written. */
export class Ledger {
  #entries: Entry[] = [];
  #sequences = new Map<string, number>();

  private constructor(readonly path: string) {}

  static open(path: string): Ledger {
    const ledger = new Ledger(resolve(path));
    if (existsSync(ledger.path)) {
      const saved = JSON.parse(readFileSync(ledger.path, "utf8"));
      if (saved.version !== 1 || !Array.isArray(saved.entries)) throw new Error("invalid collie ledger");
      ledger.#entries = saved.entries;
      for (const entry of ledger.#entries) {
        const identity = entry.payload.request_id ?? entry.payload.id;
        if (identity) ledger.#sequences.set(identity, entry.seq);
      }
    }
    return ledger;
  }

  #write(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, entries: this.#entries }), { mode: 0o600 });
    renameSync(temporary, this.path);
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
  /** Every "this does not belong on the work surface", whoever refused it: the source's rules or the Coordinator. */
  get dismissals(): Json[] { return this.latest("dismissal"); }
  get requests(): Json[] { return this.latest("request"); }
  get receipts(): Json[] { return this.latest("receipt"); }
  get deliveries(): Json[] { return this.latest("delivery"); }

  pendingRequests(now: string = new Date().toISOString()): Json[] {
    const requests = this.requests;
    const replies = this.messages.filter((message) => message.type === "human.reply");
    return requests.filter((request) => pendingRequest(request, requests, replies, now));
  }
}
