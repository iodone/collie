// The service's ledger: what the kernel's Ledger reads and appends, kept in the database's facts
// table. IO only; the rules of the history are the kernel's.

import type { Database } from "bun:sqlite";
import { identityOf, Ledger, ledgerId, pointsAtOf, taskRefOf, type Kind, type LedgerStore } from "../../kernel/ledger.ts";
import { aboutOf, originOf } from "../../kernel/message-shape.ts";
import { receiptOf } from "../../kernel/ledger.ts";

type Json = Record<string, any>;

/** The keys a fact is filtered by, as columns. The whole payload stays in `body`: a column is an
 *  index over the fact, never a second copy of its shape. */
function indexOf(kind: Kind, payload: Json): (string | null)[] {
  const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
  const at = kind === "decision" ? payload.decided_at
    : kind === "delivery" ? payload.delivered_at
    : payload.received_at;
  return [
    text(payload.type),
    text(payload.key),
    text(payload.source),
    text(payload.space),
    pointsAtOf(kind, payload),
    taskRefOf(kind, payload),
    text(kind === "decision" ? payload.occurrence?.object_key : payload.merge?.object_key),
    text(at),
    text(receiptOf(payload)?.task?.state_changed_at ?? null),
    // An input's two attributes: who said it, and what it is about.
    kind === "input" ? originOf(payload) : null,
    kind === "input" ? aboutOf(payload) : null,
  ];
}

const INSERT = "INSERT INTO facts (kind, id, type, key, source, space, points_at, task_ref, object_key, at, changed_at, origin, about, body)"
  + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

/** A Request became a Decision that asks. Rows of the old kind are rewritten once, in place: the
 *  facts table has no version, so those rows are what says this has not run yet. A person's reply
 *  keeps answering the same ask — it now names the Decision that ask became. */
function migrateAsks(db: Database): void {
  const rows = db.query("SELECT seq, id, body FROM facts WHERE kind = 'request' ORDER BY seq")
    .all() as { seq: number; id: string; body: string }[];
  if (!rows.length) return;
  const ids = new Map(rows.map((row) => [row.id, ledgerId("dc")]));
  const sourceOf = db.query("SELECT body FROM facts WHERE kind = 'input' AND id = ?");
  const update = db.query("UPDATE facts SET kind = 'decision', id = ?, type = ?, key = ?, source = ?, space = ?,"
    + " points_at = ?, task_ref = ?, object_key = ?, at = ?, changed_at = ?, origin = ?, about = ?, body = ? WHERE seq = ?");
  const rewrite = db.query("UPDATE facts SET body = ? WHERE seq = ?");
  db.transaction(() => {
    for (const row of rows) {
      const request = JSON.parse(row.body) as Json;
      const found = request.input_ref ? sourceOf.get(request.input_ref) as { body: string } | null : null;
      const message = found ? JSON.parse(found.body) as Json : null;
      const decision = {
        id: ids.get(row.id)!,
        key: message ? (message.source === "human" ? message.key : `${message.source}:${message.key}`) : row.id,
        space: request.space,
        origin: request.origin ?? "event",
        input_ref: request.input_ref ?? null,
        why: String(request.prompt ?? "需要人回答").slice(0, 140),
        decided_by: request.created_by ?? "coordinator",
        decided_at: request.created_at,
        occurrence: {
          object_key: message?.merge?.object_key ?? `ask:${row.id}`,
          kind: message?.object?.kind ?? "none",
          round: 1,
          hops: message?.hops ?? 0,
        },
        actions: [{
          kind: "ask", risk_tags: [],
          ask: {
            kind: request.kind, prompt: request.prompt,
            context_ref: request.context_ref ?? null, task_ref: request.task_ref ?? null,
            receipt_ref: request.receipt_ref ?? null, action_ref: request.action_ref ?? null,
          },
        }],
        risk: { tags: [], requires_approval: false },
        run: { kind: "build", task_ref: null },
        ...(request.supersedes_ref ? { supersedes_ref: ids.get(request.supersedes_ref) ?? request.supersedes_ref } : {}),
      };
      update.run(decision.id, ...indexOf("decision", decision), JSON.stringify(decision), row.seq);
    }
    const replies = db.query("SELECT seq, body FROM facts WHERE kind = 'input' AND json_extract(body, '$.reply.request_id') IS NOT NULL")
      .all() as { seq: number; body: string }[];
    for (const row of replies) {
      const fact = JSON.parse(row.body) as Json;
      const mapped = ids.get(fact.reply.request_id);
      if (!mapped) continue;
      fact.reply.request_id = mapped;
      rewrite.run(JSON.stringify(fact), row.seq);
    }
  })();
}

/** The history kept in `db`, labelled with where it lives. */
export function openLedger(db: Database, ref = "state.db"): Ledger {
  migrateAsks(db);
  const row = (found: unknown): Json | null => (found ? JSON.parse((found as { body: string }).body) : null);
  const read = (kind: Kind): Json[] =>
    (db.query("SELECT body FROM facts WHERE kind = ? ORDER BY seq").all(kind) as { body: string }[]).map((entry) => JSON.parse(entry.body));
  const one = (kind: Kind, id: string): Json | null =>
    row(db.query("SELECT body FROM facts WHERE kind = ? AND id = ?").get(kind, id));
  // An external system's input is known by what it is about: source and key.
  const eventOf = (source: string, key: string): Json | null =>
    row(db.query("SELECT body FROM facts WHERE kind = 'input' AND origin = 'event' AND source = ? AND key = ?").get(source, key));
  // What the projection asks for, from the columns the facts are indexed by: a Task's own history,
  // what answers a fact, and one type of message. Each reads the rows it needs, not a whole kind.
  const rows = (sql: string, ...args: string[]): Json[] =>
    (db.query(sql).all(...args) as { body: string }[]).map((entry) => JSON.parse(entry.body));
  const byTask = (kind: Kind, taskRef: string): Json[] =>
    rows("SELECT body FROM facts WHERE kind = ? AND task_ref = ? ORDER BY seq", kind, taskRef);
  const pointingAt = (kind: Kind, ref: string): Json[] =>
    rows("SELECT body FROM facts WHERE kind = ? AND points_at = ? ORDER BY seq", kind, ref);
  const ofType = (kind: Kind, type: string): Json[] =>
    rows("SELECT body FROM facts WHERE kind = ? AND type = ? ORDER BY seq", kind, type);
  const byKey = (kind: Kind, key: string): Json[] =>
    rows("SELECT body FROM facts WHERE kind = ? AND key = ? ORDER BY seq", kind, key);
  // A person's answer carries the request it answers; that reference is what makes an input a reply.
  const withReply = (kind: Kind): Json[] =>
    rows("SELECT body FROM facts WHERE kind = ? AND json_extract(body, '$.reply') IS NOT NULL ORDER BY seq", kind);
  const ofAbout = (kind: Kind, about: string): Json[] =>
    rows("SELECT body FROM facts WHERE kind = ? AND about = ? ORDER BY seq", kind, about);
  const insert = db.query(INSERT);
  const known = db.query("SELECT 1 FROM facts WHERE kind = ? AND id = ?");
  const append = db.transaction((entries: { kind: Kind; payload: Json }[]): void => {
    for (const { kind, payload } of entries) {
      const identity = identityOf(payload);
      if (identity !== undefined && known.get(kind, identity)) throw new Error(`duplicate ${kind} id: ${identity}`);
      insert.run(kind, identity ?? null, ...indexOf(kind, payload), JSON.stringify(payload));
    }
  });
  const store: LedgerStore = { read, one, eventOf, byTask, pointingAt, ofType, byKey, withReply, ofAbout, append: (entries) => append(entries) };
  return new Ledger(store, ref);
}
