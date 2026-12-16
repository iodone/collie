// What a pass keeps between its rounds: one row per key of its state, in pass_state. IO only; what
// a key means is the pass's own.

import type { Database } from "bun:sqlite";
import { acquireSpan } from "./span.ts";

type Json = Record<string, any>;

/** One pass's state as the database holds it: every key it has written, as one object. */
export function readPassState(db: Database, pass: string, scope = ""): Json {
  const rows = db.query("SELECT key, value FROM pass_state WHERE pass = ? AND scope = ?").all(pass, scope) as { key: string; value: string }[];
  return Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.value)]));
}

/** A pass's state, replaced whole: a key it no longer has is gone. */
export function writePassState(db: Database, pass: string, state: Json, scope = "", at = new Date().toISOString()): void {
  db.transaction(() => {
    db.run("DELETE FROM pass_state WHERE pass = ? AND scope = ?", pass, scope);
    const insert = db.query("INSERT INTO pass_state (pass, scope, key, value, at) VALUES (?, ?, ?, ?, ?)");
    for (const [key, value] of Object.entries(state)) insert.run(pass, scope, key, JSON.stringify(value ?? null), at);
  })();
}

/** A read-modify-write of one pass's state under its own span: a second writer is refused while one
 *  holds it, and the state is written back only when `touch()` was called. */
export async function withPassState<T>(
  db: Database, pass: string, body: (state: Json, touch: () => void) => T | Promise<T>, scope = "",
): Promise<T> {
  const release = acquireSpan(`the ${pass} pass's state`, true);
  try {
    const state = readPassState(db, pass, scope);
    let dirty = false;
    const out = await body(state, () => { dirty = true; });
    if (dirty) writePassState(db, pass, state, scope);
    return out;
  } finally {
    release();
  }
}
