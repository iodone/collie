// What a pass keeps between its rounds: one row per key of its state, in memos. IO only; what
// a key means is the pass's own.

import type { Database } from "bun:sqlite";

type Json = Record<string, any>;

/** One pass's state as the database holds it: one row, its value. A pass that kept nothing is `{}`. */
export function readPassState(db: Database, pass: string, scope = ""): Json {
  const row = db.query("SELECT value FROM memos WHERE owner = ? AND scope = ?").get(pass, scope) as { value: string } | null;
  return row ? JSON.parse(row.value) : {};
}

/** A pass's state, replaced whole: what it no longer has is gone. */
export function writePassState(db: Database, pass: string, state: Json, scope = "", at = new Date().toISOString()): void {
  db.run("INSERT OR REPLACE INTO memos (owner, scope, value, at) VALUES (?, ?, ?, ?)", pass, scope, JSON.stringify(state), at);
}

/** What a pass kept for this scope, forgotten. */
export function clearPassState(db: Database, pass: string, scope = ""): void {
  db.run("DELETE FROM memos WHERE owner = ? AND scope = ?", pass, scope);
}

/** A read-modify-write of one pass's state: the state is written back only when `touch()` was
 *  called, and only while it is still what this read saw — a save over someone else's change is
 *  refused instead of dropping it. */
export async function withPassState<T>(
  db: Database, pass: string, body: (state: Json, touch: () => void) => T | Promise<T>, scope = "",
): Promise<T> {
  const row = db.query("SELECT value FROM memos WHERE owner = ? AND scope = ?").get(pass, scope) as { value: string } | null;
  const state: Json = row ? JSON.parse(row.value) : {};
  let dirty = false;
  const out = await body(state, () => { dirty = true; });
  if (dirty) {
    const value = JSON.stringify(state);
    const at = new Date().toISOString();
    const landed = (row
      ? db.run("UPDATE memos SET value = ?, at = ? WHERE owner = ? AND scope = ? AND value = ?", value, at, pass, scope, row.value)
      : db.run("INSERT INTO memos (owner, scope, value, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", pass, scope, value, at)
    ).changes;
    if (!landed) throw new Error(`the ${pass} pass's state changed while it was held`);
  }
  return out;
}
