// Collie's one database: what the service keeps between runs. IO only — the shapes are the
// kernel's and the protocol's, and a table's columns are the keys the service filters on.
//
// What the system asks for is a column; what it only carries is the row's own value
// (`facts.body`, an entity's `data`, a memo's `value`).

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
  // Entities: what identifies a row and what it is filtered by are columns; the row itself is
  // `data`, so a key it has is there and a key it never had is not.
  `CREATE TABLE IF NOT EXISTS task_lists (
     list_id INTEGER PRIMARY KEY,
     folder  TEXT NOT NULL UNIQUE,
     slug    TEXT NOT NULL,
     prefix  TEXT NOT NULL,
     next    INTEGER NOT NULL,
     data    TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS tasks (
     list_id     INTEGER NOT NULL REFERENCES task_lists(list_id) ON DELETE CASCADE,
     id          INTEGER NOT NULL,
     state       TEXT NOT NULL CONSTRAINT task_state CHECK (state IN ('todo','running','ready','done')),
     space       TEXT,
     object_kind TEXT,
     object_id   TEXT,
     created_at  INTEGER,
     data        TEXT NOT NULL,
     PRIMARY KEY (list_id, id)
   )`,
  `CREATE INDEX IF NOT EXISTS tasks_state  ON tasks(state, space)`,
  `CREATE INDEX IF NOT EXISTS tasks_object ON tasks(object_kind, object_id)`,
  `CREATE TABLE IF NOT EXISTS automations (
     list_id  INTEGER NOT NULL REFERENCES task_lists(list_id) ON DELETE CASCADE,
     position INTEGER NOT NULL,
     id       INTEGER,
     data     TEXT NOT NULL,
     PRIMARY KEY (list_id, position)
   )`,
  `CREATE INDEX IF NOT EXISTS automations_id ON automations(list_id, id)`,
  `CREATE TABLE IF NOT EXISTS artifacts (
     library  TEXT NOT NULL,
     folder   TEXT NOT NULL,
     id       TEXT NOT NULL,
     slug     TEXT,
     position INTEGER NOT NULL,
     task     TEXT,
     data     TEXT NOT NULL,
     PRIMARY KEY (library, folder, id)
   )`,
  `CREATE INDEX IF NOT EXISTS artifacts_id   ON artifacts(library, id)`,
  `CREATE INDEX IF NOT EXISTS artifacts_slug ON artifacts(library, slug)`,
  `CREATE INDEX IF NOT EXISTS artifacts_task ON artifacts(library, task)`,
  `CREATE TABLE IF NOT EXISTS lanes (
     lane_key       TEXT PRIMARY KEY,
     input_id       TEXT NOT NULL,
     open           INTEGER NOT NULL,
     cooldown_until TEXT,
     owed           INTEGER,
     data           TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS notifications (
     id   TEXT PRIMARY KEY,
     at   TEXT NOT NULL,
     data TEXT NOT NULL
   )`,
  // Facts: the append-only history. What a fact is about is a column; the fact itself is `body`.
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
     origin     TEXT,            -- event | human | collie（只对 kind = 'input' 有意义）
     about      TEXT,            -- claim | receipt（只对 kind = 'input' 有意义）
     body       TEXT NOT NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS facts_id     ON facts(kind, id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS facts_event  ON facts(source, key) WHERE kind = 'input' AND origin = 'event'`,
  `CREATE INDEX IF NOT EXISTS facts_key    ON facts(kind, key)`,
  `CREATE INDEX IF NOT EXISTS facts_reply  ON facts(json_extract(body, '$.reply')) WHERE kind = 'input'`,
  `CREATE INDEX IF NOT EXISTS facts_points ON facts(kind, points_at)`,
  `CREATE INDEX IF NOT EXISTS facts_task   ON facts(kind, task_ref)`,
  `CREATE INDEX IF NOT EXISTS facts_object ON facts(kind, object_key)`,
  `CREATE INDEX IF NOT EXISTS facts_space  ON facts(kind, space, at)`,
  `CREATE INDEX IF NOT EXISTS facts_supersedes ON facts(json_extract(body, '$.supersedes_ref')) WHERE kind = 'decision'`,
  `CREATE INDEX IF NOT EXISTS facts_ask ON facts(kind) WHERE kind = 'decision' AND instr(body, '"kind":"ask"') > 0`,
  // Memos: what a pass keeps between its rounds. One row per owner and scope; the pass's whole
  // state is that row's value.
  `CREATE TABLE IF NOT EXISTS claims (
     key TEXT PRIMARY KEY,
     at  INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS memos (
     owner TEXT NOT NULL,
     scope TEXT NOT NULL DEFAULT '',
     value TEXT NOT NULL,
     at    TEXT,
     PRIMARY KEY (owner, scope)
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
  // A database written before a Task could name its object keeps its table: the columns are added.
  for (const column of ["object_kind", "object_id"]) {
    if (!db.query("SELECT 1 FROM pragma_table_info('tasks') WHERE name = ?").get(column)) db.run(`ALTER TABLE tasks ADD COLUMN ${column} TEXT`);
  }
  return db;
}
