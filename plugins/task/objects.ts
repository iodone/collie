// What a Task is about, in the Message object's own words: `{ kind: "mr", id: "olap/sol-datum!90" }`.
// The kind is Collie's own (`mr` covers a GitHub pull request too); the id is the one
// `objectIdFor` built, so two Tasks about one object compare equal without parsing anything.
// Not a proof anchor: those are the `commit:*` / `file:*` refs a Receipt has to carry.
// It lives on the Task's own row: what a Task is about is the Task's, not a side index.

import type { Database } from "bun:sqlite";
import { parseRef } from "../../kernel/task-ref.ts";

export interface TaskObject {
  kind: string;
  id: string;
}

/** `--object mr:olap/sol-datum!90` → `{ kind: "mr", id: "olap/sol-datum!90" }`. */
export function parseObjectFlag(value: string | undefined): TaskObject | null {
  if (value === undefined) return null;
  const index = value.indexOf(":");
  if (index <= 0 || index === value.length - 1) {
    throw new Error(`--object 需要 <kind>:<id>（如 mr:olap/sol-datum!90），收到 ${value}`);
  }
  return { kind: value.slice(0, index), id: value.slice(index + 1) };
}

/** The Task → object index: every Task that says what it is about, by the ref a person says. */
export function loadObjects(db: Database): Record<string, TaskObject> {
  const rows = db.query(`SELECT l.prefix AS prefix, t.id AS id, t.object_kind AS kind, t.object_id AS object
    FROM tasks t JOIN task_lists l ON l.list_id = t.list_id
    WHERE t.object_kind IS NOT NULL AND t.object_id IS NOT NULL`).all() as { prefix: string; id: number; kind: string; object: string }[];
  return Object.fromEntries(rows.map((row) => [`${row.prefix}-${row.id}`, { kind: row.kind, id: row.object }]));
}

/** The Task a ref names: a label key (`<slug>#<n>`, what a terminal carries) or a canonical
 *  `HAT-4`. Null when no list holds it. */
function taskOfRef(db: Database, ref: string): { list_id: number; id: number } | null {
  const text = String(ref).trim();
  const hash = text.lastIndexOf("#");
  const found = (sql: string, ...args: (string | number)[]): { list_id: number; id: number } | null =>
    (db.query(sql).get(...args) as { list_id: number; id: number } | null) ?? null;
  const byList = "SELECT t.list_id AS list_id, t.id AS id FROM tasks t JOIN task_lists l ON l.list_id = t.list_id WHERE ";
  if (hash > 0) {
    const number = Number(text.slice(hash + 1));
    return Number.isInteger(number) ? found(`${byList}l.slug = ? AND t.id = ?`, text.slice(0, hash), number) : null;
  }
  let parsed: { prefix: string | null; number: number };
  try { parsed = parseRef(text); } catch { return null; }
  return parsed.prefix ? found(`${byList}l.prefix = ? AND t.id = ?`, parsed.prefix, parsed.number) : null;
}

/** What this Task is about. A ref no list holds is left alone: the gate that reads the index is
 *  about Tasks that exist. */
export function recordObject(db: Database, ref: string, object: TaskObject): void {
  const found = taskOfRef(db, ref);
  if (!found) return;
  db.run("UPDATE tasks SET object_kind = ?, object_id = ? WHERE list_id = ? AND id = ?", object.kind, object.id, found.list_id, found.id);
}
