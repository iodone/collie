// The service's ledger: what the kernel's Ledger reads and appends, kept in the database's facts
// table. IO only; the rules of the history are the kernel's.

import type { Database } from "bun:sqlite";
import { identityOf, Ledger, type Kind, type LedgerStore } from "../../kernel/ledger.ts";

type Json = Record<string, any>;

/** The keys a fact is filtered by, as columns. The whole payload stays in `body`: a column is an
 *  index over the fact, never a second copy of its shape. */
function indexOf(kind: Kind, payload: Json): (string | null)[] {
  const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
  const at = kind === "decision" ? payload.decided_at
    : kind === "receipt" ? payload.received_at
    : kind === "case" || kind === "request" ? payload.created_at
    : kind === "delivery" ? payload.delivered_at
    : payload.received_at;
  const pointsAt = kind === "decision" || kind === "request" ? payload.case_ref
    : kind === "receipt" || kind === "delivery" ? payload.decision_ref
    : kind === "case" ? payload.message?.ref
    : kind === "message" ? payload.ref
    : null;
  const taskRef = kind === "decision" ? payload.run?.task_ref
    : kind === "receipt" ? payload.task?.id
    : kind === "request" ? payload.task_ref
    : null;
  return [
    text(payload.type),
    text(payload.key),
    text(payload.source),
    text(payload.space),
    text(pointsAt),
    text(taskRef),
    text(kind === "decision" ? payload.occurrence?.object_key : payload.merge?.object_key),
    text(at),
    text(kind === "receipt" ? payload.task?.state_changed_at : null),
  ];
}

const INSERT = "INSERT INTO facts (kind, id, type, key, source, space, points_at, task_ref, object_key, at, changed_at, body)"
  + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

/** The history kept in `db`, labelled with where it lives. */
export function openLedger(db: Database, ref = "state.db"): Ledger {
  const row = (found: unknown): Json | null => (found ? JSON.parse((found as { body: string }).body) : null);
  const read = (kind: Kind): Json[] =>
    (db.query("SELECT body FROM facts WHERE kind = ? ORDER BY seq").all(kind) as { body: string }[]).map((entry) => JSON.parse(entry.body));
  const one = (kind: Kind, id: string): Json | null =>
    row(db.query("SELECT body FROM facts WHERE kind = ? AND id = ?").get(kind, id));
  const eventOf = (source: string, key: string): Json | null =>
    row(db.query("SELECT body FROM facts WHERE kind = 'event' AND source = ? AND key = ?").get(source, key));
  const insert = db.query(INSERT);
  const known = db.query("SELECT 1 FROM facts WHERE kind = ? AND id = ?");
  const append = db.transaction((entries: { kind: Kind; payload: Json }[]): void => {
    for (const { kind, payload } of entries) {
      const identity = identityOf(payload);
      if (identity !== undefined && known.get(kind, identity)) throw new Error(`duplicate ${kind} id: ${identity}`);
      insert.run(kind, identity ?? null, ...indexOf(kind, payload), JSON.stringify(payload));
    }
  });
  const store: LedgerStore = { read, one, eventOf, append: (entries) => append(entries) };
  return new Ledger(store, ref);
}
