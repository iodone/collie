// The service's own state files. IO only: what a document contains is decided elsewhere.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Database } from "bun:sqlite";

type Json = Record<string, any>;

/** Writes a document whole or not at all: a reader never sees a partial file. */
export function writeJsonAtomic(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

/** What a turn's outcome was, per kind and turn: the CoordinatorResult a reply or commit left, so
 *  a turn that is retried does not run twice. */
export function readOutcome(db: Database, kind: string, turnId: string): Json | null {
  const row = db.query("SELECT value FROM pass_state WHERE pass = 'outcome' AND scope = ? AND key = ?").get(kind, turnId) as { value: string } | null;
  return row ? JSON.parse(row.value) : null;
}

export function writeOutcome(db: Database, kind: string, turnId: string, outcome: Json): void {
  db.run("INSERT OR REPLACE INTO pass_state (pass, scope, key, value, at) VALUES ('outcome', ?, ?, ?, ?)",
    kind, turnId, JSON.stringify(outcome), new Date().toISOString());
}

/** One notification per id: the file existing is what "already told" means. */
export function notify(db: Database, id: string, title: string, body: string, options: { replace?: boolean; extra?: Json } = {}): void {
  // One row per id, written on its own: two notifications never overwrite each other. `replace`
  // is the latest words for an id already waiting (an FYI whose count grew).
  db.run(`INSERT OR ${options.replace ? "REPLACE" : "IGNORE"} INTO pass_state (pass, scope, key, value, at) VALUES ('notifications', '', ?, ?, ?)`,
    id, JSON.stringify({ id, title, body, ...(options.extra ?? {}) }), new Date().toISOString());
}

/** What is waiting to be told, taken: a notification is shown once, whoever asks first. */
export function takeNotifications(db: Database): Json[] {
  const rows = db.query("DELETE FROM pass_state WHERE pass = 'notifications' AND scope = '' RETURNING value").all() as { value: string }[];
  return rows.map((row) => JSON.parse(row.value));
}

/** Where the person's settings live: `COLLIE_TASK_SETTINGS`, else Collie's own file. */
export const settingsPath = (): string => process.env.COLLIE_TASK_SETTINGS || join(homedir(), ".config", "collie", "settings.json");

/** The person's settings file as it is ({} when there is none or it cannot be read). */
export function readSettings(path: string): Json {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}

/** The person's settings file, written whole: a temporary file, then renamed into place. */
export function writeSettings(path: string, data: Json): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.${process.pid}.tmp`, JSON.stringify(data, null, 2));
  renameSync(`${path}.${process.pid}.tmp`, path);
}
