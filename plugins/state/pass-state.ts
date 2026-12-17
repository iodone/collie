// What a pass keeps between its rounds: one row per key of its state, in pass_state. IO only; what
// a key means is the pass's own.

import type { Database } from "bun:sqlite";
import { acquireSpan } from "./span.ts";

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
