// The service's ledger: what the kernel's Ledger reads and appends, kept in the database's facts
// table. IO only; the rules of the history are the kernel's.

import type { Database } from "bun:sqlite";
import { identityOf, Ledger, pointsAtOf, taskRefOf, type Kind, type LedgerStore } from "../../kernel/ledger.ts";
import { aboutOf, occurrenceKey, originOf } from "../../kernel/input-shape.ts";
import { receiptOf } from "../../kernel/ledger.ts";

type Json = Record<string, any>;

/** The keys a fact is filtered by, as columns. The whole payload stays in `body`: a column is an
 *  index over the fact, never a second copy of its shape. */
function indexOf(kind: Kind, payload: Json): (string | null)[] {
  const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
  const at = kind === "decision" ? payload.decided_at
    : kind === "delivery" ? payload.delivered_at
    : kind === "context" ? payload.created_at
    : payload.received_at;
  const objectKey = kind === "decision" ? payload.occurrence?.object_key
    : kind === "input" ? occurrenceKey(payload)
    : kind === "context" && payload.object?.kind && payload.object?.id ? `${payload.object.kind}:${payload.object.id}`
    : null;
  return [
    text(payload.type),
    text(payload.key),
    text(payload.source),
    text(payload.space),
    pointsAtOf(kind, payload),
    taskRefOf(kind, payload),
    text(objectKey),
    text(at),
    text(receiptOf(payload)?.task?.state_changed_at ?? null),
    // An input's two attributes: who said it, and what it is about.
    kind === "input" ? originOf(payload) : null,
    kind === "input" ? aboutOf(payload) : null,
  ];
}

const INSERT = "INSERT INTO facts (kind, id, type, key, source, space, points_at, task_ref, object_key, at, changed_at, origin, about, body)"
  + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

/** The history kept in `db`, labelled with where it lives. */
export function openLedger(db: Database, ref = "state.db"): Ledger {
  const row = (found: unknown): Json | null => (found ? JSON.parse((found as { body: string }).body) : null);
  const read = (kind: Kind): Json[] =>
    (db.query("SELECT body FROM facts WHERE kind = ? ORDER BY seq").all(kind) as { body: string }[]).map((entry) => JSON.parse(entry.body));
  const one = (kind: Kind, id: string): Json | null =>
    row(db.query("SELECT body FROM facts WHERE kind = ? AND id = ?").get(kind, id));
  // An external system's input is known by what it is about: source and key.
  const inputOf = (source: string, key: string): Json | null =>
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
  // The index is partial on the one kind that carries a reply, so that kind names itself in the
  // query: a bound parameter cannot be matched against a partial index's own condition.
  const withReply = (kind: Kind): Json[] =>
    kind === "input"
      ? rows("SELECT body FROM facts WHERE kind = 'input' AND json_extract(body, '$.reply') IS NOT NULL ORDER BY seq")
      : rows("SELECT body FROM facts WHERE kind = ? AND json_extract(body, '$.reply') IS NOT NULL ORDER BY seq", kind);
  const ofAbout = (kind: Kind, about: string): Json[] =>
    rows("SELECT body FROM facts WHERE kind = ? AND about = ? ORDER BY seq", kind, about);
  const taskBoundOr = (kind: Kind, ids: string[]): Json[] =>
    ids.length
      ? rows(`SELECT body FROM facts WHERE kind = ? AND (task_ref IS NOT NULL OR id IN (${ids.map(() => "?").join(",")})) ORDER BY seq`, kind, ...ids)
      : rows("SELECT body FROM facts WHERE kind = ? AND task_ref IS NOT NULL ORDER BY seq", kind);
  // An ask is a Decision whose actions carry one. The index is partial on the body mentioning an
  // ask action, so the rows that cannot ask are never read; `askOf` still decides which do.
  const asking = (): Json[] =>
    rows(`SELECT body FROM facts WHERE kind = 'decision' AND instr(body, '"kind":"ask"') > 0 ORDER BY seq`);
  // Same reason as above: the supersedes index is partial on decisions.
  const superseding = (kind: Kind): string[] => {
    const found = kind === "decision"
      // The planner reaches for another index here and then sorts; this one answers the whole
      // question from its own entries, so the query names it.
      ? db.query("SELECT DISTINCT json_extract(body, '$.supersedes_ref') AS ref FROM facts INDEXED BY facts_supersedes WHERE kind = 'decision' AND json_extract(body, '$.supersedes_ref') IS NOT NULL").all()
      : db.query("SELECT DISTINCT json_extract(body, '$.supersedes_ref') AS ref FROM facts WHERE kind = ? AND json_extract(body, '$.supersedes_ref') IS NOT NULL").all(kind);
    return (found as { ref: string }[]).map((row) => row.ref);
  };
  // The same two rules as above: the supersedes index is partial on decisions, so that kind names it.
  const supersededBy = (kind: Kind, ref: string): Json[] =>
    kind === "decision"
      ? rows("SELECT body FROM facts INDEXED BY facts_supersedes WHERE kind = 'decision' AND json_extract(body, '$.supersedes_ref') = ? ORDER BY seq", ref)
      : rows("SELECT body FROM facts WHERE kind = ? AND json_extract(body, '$.supersedes_ref') = ? ORDER BY seq", kind, ref);
  const ofObjectKey = (kind: Kind, objectKey: string): Json[] =>
    rows("SELECT body FROM facts WHERE kind = ? AND object_key = ? ORDER BY seq", kind, objectKey);
  const since = (kind: Kind, at: string): Json[] =>
    rows("SELECT body FROM facts WHERE kind = ? AND at >= ? ORDER BY seq", kind, at);
  const recentInSpace = (kind: Kind, space: string, limit: number): Json[] =>
    (db.query("SELECT body FROM facts WHERE kind = ? AND space = ? ORDER BY seq DESC LIMIT ?").all(kind, space, limit) as { body: string }[])
      .map((entry) => JSON.parse(entry.body)).reverse();
  const count = (kind: Kind): number =>
    (db.query("SELECT COUNT(*) AS n FROM facts WHERE kind = ?").get(kind) as { n: number }).n;
  const allOf = (kind: Kind, ids: string[]): Json[] =>
    rows(`SELECT body FROM facts WHERE kind = ? AND id IN (${ids.map(() => "?").join(",")}) ORDER BY seq`, kind, ...ids);
  const insert = db.query(INSERT);
  const known = db.query("SELECT 1 FROM facts WHERE kind = ? AND id = ?");
  const append = db.transaction((entries: { kind: Kind; payload: Json }[]): void => {
    for (const { kind, payload } of entries) {
      const identity = identityOf(payload);
      if (identity !== undefined && known.get(kind, identity)) throw new Error(`duplicate ${kind} id: ${identity}`);
      insert.run(kind, identity ?? null, ...indexOf(kind, payload), JSON.stringify(payload));
    }
  });
  const store: LedgerStore = { read, one, inputOf, byTask, pointingAt, ofType, byKey, withReply, ofAbout, taskBoundOr, asking, superseding, supersededBy, ofObjectKey, since, recentInSpace, count, allOf, append: (entries) => append(entries) };
  return new Ledger(store, ref);
}
