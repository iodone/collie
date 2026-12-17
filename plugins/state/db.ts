// Collie's one database: what the service keeps between runs. IO only — the shapes are the
// kernel's and the protocol's, and a table's columns are the keys the service filters on.
//
// What the system asks for is a column; what it only carries is a value on the row that owns it
// (`facts.body`, `tasks.agents`, `artifacts.versions`, `lanes.decision_ids`, `pass_state.value`).

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";


/** A list's automations, as rows: what a list is asked for by (its id and its place) is a column,
 *  and the automation itself stays one value. */
const automationsTable = (schema: string): string => `CREATE TABLE IF NOT EXISTS ${schema}.automations (
  list_id  INTEGER NOT NULL REFERENCES task_lists(list_id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  id       INTEGER,
  body     TEXT NOT NULL,
  PRIMARY KEY (list_id, position)
)`;
const automationsIndex = (schema: string): string =>
  `CREATE INDEX IF NOT EXISTS ${schema}.automations_id ON automations(list_id, id)`;

const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS task_lists (
     list_id INTEGER PRIMARY KEY,
     folder  TEXT NOT NULL UNIQUE,
     kind    TEXT NOT NULL,
     name    TEXT NOT NULL,
     slug    TEXT NOT NULL,
     prefix  TEXT NOT NULL,
     next    INTEGER NOT NULL,
     rest    TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS tasks (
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
     object_kind TEXT,
     object_id   TEXT,
     agents      TEXT,
     backup      TEXT,
     rest        TEXT,
     absent      TEXT,
     PRIMARY KEY (list_id, id)
   )`,
  `CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state, space)`,
  automationsTable("main"),
  automationsIndex("main"),
  `CREATE TABLE IF NOT EXISTS facts (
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
  `CREATE UNIQUE INDEX IF NOT EXISTS facts_id     ON facts(kind, id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS facts_event  ON facts(source, key) WHERE kind = 'event'`,
  `CREATE INDEX IF NOT EXISTS facts_message_key    ON facts(key) WHERE kind = 'message'`,
  `CREATE INDEX IF NOT EXISTS facts_points ON facts(kind, points_at)`,
  `CREATE INDEX IF NOT EXISTS facts_task   ON facts(kind, task_ref)`,
  `CREATE INDEX IF NOT EXISTS facts_object ON facts(kind, object_key)`,
  `CREATE INDEX IF NOT EXISTS facts_space  ON facts(kind, space, at)`,
  `CREATE TABLE IF NOT EXISTS artifacts (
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
  `CREATE INDEX IF NOT EXISTS artifacts_id     ON artifacts(store, id)`,
  `CREATE INDEX IF NOT EXISTS artifacts_slug   ON artifacts(store, slug)`,
  `CREATE INDEX IF NOT EXISTS artifacts_task   ON artifacts(store, task)`,
  `CREATE TABLE IF NOT EXISTS lanes (
     lane_key       TEXT PRIMARY KEY,
     event_id       TEXT,
     open           INTEGER,
     dispatch       TEXT,
     cooldown_until INTEGER,
     owed           INTEGER,
     decision_ids   TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS pass_state (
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
  // In rowid order, not in whatever order the planner walks: a dump read back into an empty
  // database has to come out the same text.
  return Object.fromEntries(tables.map(({ name }) => [name, db.query(`SELECT * FROM ${name} ORDER BY rowid`).all() as Record<string, unknown>[]]));
}

/** What SQLite itself says about this database after something was imported into it: every page
 *  and every constraint holds. An import that left the database inconsistent says so here, when
 *  the file it read can still be read again. */
export function checkIntegrity(db: Database, what: string): void {
  const problems = (db.query("PRAGMA integrity_check").all() as { integrity_check: string }[]).map((row) => row.integrity_check);
  if (problems.length !== 1 || problems[0] !== "ok") throw new Error(`${what}: the database fails its integrity check: ${problems.join("; ")}`);
  const broken = (db.query("PRAGMA foreign_key_check").all() as { table: string; rowid: number | null }[]);
  if (broken.length) throw new Error(`${what}: ${broken.length} row(s) break a foreign key, the first in ${broken[0].table}`);
}

/** The state directory's database, with its tables. There is no older shape to bring up: a
 *  database is this one, or it is not read. */
export function openStateDb(stateDir: string): Database {
  const path = join(stateDir, "state.db");
  mkdirSync(stateDir, { recursive: true });
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
  db.transaction(() => { for (const statement of SCHEMA) db.run(statement); })();
  return db;
}
