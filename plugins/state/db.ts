// Collie's one database: what the service keeps between runs. IO only — the shapes are the
// kernel's and the protocol's, and a table's columns are the keys the service filters on.
//
// What the system asks for is a column; what it only carries is a value on the row that owns it
// (`facts.body`, `tasks.agents`, `artifacts.versions`, `lanes.decision_ids`, `pass_state.value`).

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const SCHEMA_VERSION = 1;

const SCHEMA: string[] = [
  `CREATE TABLE task_lists (
     list_id INTEGER PRIMARY KEY,
     folder  TEXT NOT NULL UNIQUE,
     kind    TEXT NOT NULL,
     name    TEXT NOT NULL,
     slug    TEXT NOT NULL,
     prefix  TEXT NOT NULL,
     next    INTEGER NOT NULL,
     automations TEXT,
     rest    TEXT
   )`,
  `CREATE TABLE tasks (
     list_id     INTEGER NOT NULL REFERENCES task_lists(list_id) ON DELETE CASCADE,
     id          INTEGER NOT NULL,
     title       TEXT,
     prompt      TEXT,
     mode        TEXT,
     state       TEXT CONSTRAINT task_state CHECK (state IN ('todo','running','ready','done')),
     created_at  INTEGER,
     started_at  INTEGER,
     ready_at    INTEGER,
     done_at     INTEGER,
     done_by     TEXT,
     space       TEXT,
     project     TEXT,
     worktree    TEXT,
     branch      TEXT,
     base        TEXT,
     head        TEXT,
     ended_at    INTEGER,
     summary     TEXT,
     details     TEXT,
     proof_id    TEXT,
     proof_title TEXT,
     archived    INTEGER,
     playbook    TEXT,
     agents_md   TEXT,
     base_set    INTEGER,
     agent       TEXT,
     model       TEXT,
     ready_turns TEXT,
     queued_at   INTEGER,
     scheduled_for INTEGER,
     attention   TEXT,
     agents      TEXT,
     backup      TEXT,
     rest        TEXT,
     absent      TEXT,
     PRIMARY KEY (list_id, id)
   )`,
  `CREATE INDEX tasks_state ON tasks(state, space)`,
  `CREATE TABLE facts (
     seq        INTEGER PRIMARY KEY,
     kind       TEXT NOT NULL,
     id         TEXT NOT NULL,
     type       TEXT,
     key        TEXT,
     source     TEXT,
     space      TEXT,
     points_at  TEXT,
     task_ref   TEXT,
     object_key TEXT,
     at         TEXT,
     changed_at TEXT,
     body       TEXT NOT NULL
   )`,
  `CREATE UNIQUE INDEX facts_id     ON facts(kind, id)`,
  `CREATE UNIQUE INDEX facts_event  ON facts(source, key) WHERE kind = 'event'`,
  `CREATE INDEX facts_points ON facts(kind, points_at)`,
  `CREATE INDEX facts_task   ON facts(kind, task_ref)`,
  `CREATE INDEX facts_object ON facts(kind, object_key)`,
  `CREATE INDEX facts_space  ON facts(kind, space, at)`,
  `CREATE TABLE artifacts (
     store     TEXT NOT NULL,
     folder    TEXT NOT NULL,
     id        TEXT NOT NULL,
     slug      TEXT NOT NULL,
     position  INTEGER NOT NULL,
     title     TEXT,
     task      TEXT,
     created   INTEGER,
     version   INTEGER,
     at        INTEGER,
     publisher TEXT,
     versions  TEXT,
     files     TEXT,
     rest      TEXT,
     PRIMARY KEY (store, folder, id)
   )`,
  `CREATE INDEX artifacts_id     ON artifacts(store, id)`,
  `CREATE INDEX artifacts_slug   ON artifacts(store, slug)`,
  `CREATE INDEX artifacts_task   ON artifacts(store, task)`,
  `CREATE TABLE lanes (
     lane_key       TEXT PRIMARY KEY,
     event_id       TEXT,
     open           INTEGER,
     dispatch       TEXT,
     cooldown_until INTEGER,
     owed           INTEGER,
     decision_ids   TEXT
   )`,
  `CREATE TABLE imported (
     kind  TEXT NOT NULL,
     store TEXT NOT NULL,
     key   TEXT NOT NULL,
     at    TEXT,
     PRIMARY KEY (kind, store, key)
   )`,
  `CREATE TABLE pass_state (
     pass  TEXT NOT NULL,
     scope TEXT NOT NULL,
     key   TEXT NOT NULL,
     value TEXT NOT NULL,
     at    TEXT,
     PRIMARY KEY (pass, scope, key)
   )`,
];

/** The files this database replaced, under one state directory and one task store. A machine that
 *  still has them has not been migrated, and saying so beats starting empty beside them. */
/** Every table, as it is kept: what `collie service export` prints and what a backup holds. */
export function dumpState(db: Database): Record<string, Record<string, unknown>[]> {
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [name, db.query(`SELECT * FROM ${name}`).all() as Record<string, unknown>[]]));
}

/** The state directory's database: created with its schema when it is new, and refused when a
 *  newer Collie wrote it. */
export function openStateDb(stateDir: string): Database {
  const path = join(stateDir, "state.db");
  mkdirSync(stateDir, { recursive: true });
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
  const version = Number((db.query("PRAGMA user_version").get() as { user_version: number }).user_version);
  if (version > SCHEMA_VERSION) {
    db.close();
    throw new Error(`${path} was written by a newer Collie (schema ${version}, this one reads ${SCHEMA_VERSION})`);
  }
  if (version < SCHEMA_VERSION) {
    db.transaction(() => {
      for (const statement of SCHEMA) db.run(statement);
      db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    })();
  }
  return db;
}
