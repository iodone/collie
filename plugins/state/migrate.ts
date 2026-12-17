// One-shot import of the files the database replaced. IO only; what a file means is decided
// elsewhere.

import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Entry, Kind } from "../../kernel/ledger.ts";
import { openStore, storePath, storeRoot } from "../task/store.ts";
import { artifactsStore, storePath as artifactSlug, writeArtifacts } from "../artifacts/store.ts";
import { saveLanes } from "./ingress.ts";
import { writePassState } from "./pass-state.ts";
import { openLedger } from "./ledger.ts";

type Json = Record<string, any>;

/** The namespace a history written before Collie had its own task layer carries, and the one it
 *  carries now. A Decision's key was derived from it (`<source>:<message key>`), so both move:
 *  a history that still says the old one would have keys nothing derives any more. */
const OLD_SOURCE = "herdr-task";
const SOURCE = "collie";

function moveNamespace(entries: Entry[]): boolean {
  let moved = false;
  for (const { payload } of entries) {
    if (payload.source === OLD_SOURCE) { payload.source = SOURCE; moved = true; }
    if (payload.message?.source === OLD_SOURCE) { payload.message.source = SOURCE; moved = true; }
    if (typeof payload.key === "string" && payload.key.startsWith(`${OLD_SOURCE}:`)) {
      payload.key = `${SOURCE}:${payload.key.slice(OLD_SOURCE.length + 1)}`;
      moved = true;
    }
  }
  return moved;
}

/** The file an import read is kept beside itself as `<name>.pre-sqlite`: nothing reads it again,
 *  and a file that is still there is one this import has not taken in. */
function supersede(path: string): void {
  try { renameSync(path, `${path}.pre-sqlite`); } catch { /* a read-only directory keeps the file */ }
}

/** How many rows a table holds for one key; an import that wrote something else says so and is
 *  rolled back, so the file it read is still there to read again. */
function expectRows(db: Database, what: string, sql: string, args: (string | number)[], wanted: number): void {
  const got = Number((db.query(sql).get(...args) as { n: number }).n);
  if (got !== wanted) throw new Error(`${what}: the file held ${wanted}, the database holds ${got}`);
}

/** Imports a `ledger.json` into the database's facts table, oldest entry first, moving a history
 *  written under the old namespace on the way. Returns how many entries came in. */
export function migrateLedger(db: Database, file: string): number {
  if (!existsSync(file)) return 0;
  if (db.query("SELECT 1 FROM facts LIMIT 1").get()) throw new Error("this database already holds a history");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  if (saved.version !== 1 || !Array.isArray(saved.entries)) throw new Error(`invalid collie ledger: ${file}`);
  const entries = saved.entries as Entry[];
  moveNamespace(entries);
  db.transaction(() => {
    openLedger(db, file).appendMany(entries.map(({ kind, payload }) => ({ kind: kind as Kind, payload: payload as Json })));
    expectRows(db, file, "SELECT COUNT(*) AS n FROM facts", [], entries.length);
  })();
  supersede(file);
  return entries.length;
}

/** Imports the task lists an older Collie kept as files (`<slug>.json` in the store's directory)
 *  into the database. A list the database already holds is left as it is — the database is the
 *  newer truth — so this is safe on every start. A list the store cannot open is left as a file
 *  and named in `skipped`. */
export function migrateTaskLists(db: Database, dir?: string): { moved: number; skipped: string[] } {
  const root = storeRoot(dir, db);
  let names: string[];
  // The directory also holds the service's own dotfiles; a list is any other .json in it.
  try { names = readdirSync(root.dir).filter((name) => name.endsWith(".json") && !name.startsWith(".")).sort(); } catch { return { moved: 0, skipped: [] }; }
  let moved = 0;
  const skipped: string[] = [];
  for (const name of names) {
    let data: Json;
    try { data = JSON.parse(readFileSync(join(root.dir, name), "utf8")); } catch { skipped.push(name); continue; }
    const folder = data?.folder;
    if (typeof folder !== "string" || !folder) { skipped.push(name); continue; }
    if (db.query("SELECT 1 FROM task_lists WHERE slug = ?").get(storePath(root, folder).slug)) continue;
    try {
      const wanted = Array.isArray(data.tasks) ? data.tasks.length : 0;
      db.transaction(() => {
        const store = openStore(root, { folder, kind: data.kind ?? "folder", name: data.name ?? basename(folder), common: null });
        Object.assign(store.data, data, { folder: store.loc.folder, kind: store.loc.kind, name: store.loc.name });
        store.dirty = true;
        store.close(true);
        expectRows(db, name, "SELECT COUNT(*) AS n FROM tasks WHERE list_id = (SELECT list_id FROM task_lists WHERE slug = ?)", [store.slug], wanted);
      })();
      supersede(join(root.dir, name));
      moved++;
    } catch { skipped.push(name); }
  }
  return { moved, skipped };
}

/** Imports the artifact lists an older Collie kept as files (`<slug>.json` in the artifacts home)
 *  into the database. A folder the database already holds is left as it is — the database is the
 *  newer truth — so this is safe on every start. */
export function migrateArtifacts(db: Database, dir?: string): { moved: number; skipped: string[] } {
  const home = process.env.HOME || homedir();
  const root = artifactsStore(dir ? { COLLIE_ARTIFACTS_HOME: dir } : process.env, home);
  let names: string[];
  try { names = readdirSync(root).filter((name) => name.endsWith(".json") && !name.startsWith(".")).sort(); } catch { return { moved: 0, skipped: [] }; }
  let moved = 0;
  const skipped: string[] = [];
  for (const name of names) {
    let data: Json;
    try { data = JSON.parse(readFileSync(join(root, name), "utf8")); } catch { skipped.push(join(root, name)); continue; }
    const folder = data?.folder;
    if (typeof folder !== "string" || !folder) { skipped.push(join(root, name)); continue; }
    // A folder this import already brought in stays as the database has it: an artifact removed
    // since would otherwise come back with the file it was imported from.
    if (db.query("SELECT 1 FROM imported WHERE kind = 'artifacts' AND store = ? AND key = ?").get(root, folder)) continue;
    try {
      const wanted = Array.isArray(data.artifacts) ? data.artifacts.length : 0;
      db.transaction(() => {
        writeArtifacts(db, root, folder, artifactSlug(db, root, folder, home).slug, Array.isArray(data.artifacts) ? data.artifacts : []);
        expectRows(db, name, "SELECT COUNT(*) AS n FROM artifacts WHERE store = ? AND folder = ?", [root, folder], wanted);
        db.run("INSERT INTO imported (kind, store, key, at) VALUES ('artifacts', ?, ?, ?)", root, folder, new Date().toISOString());
      })();
      supersede(join(root, name));
      moved++;
    } catch { skipped.push(join(root, name)); }
  }
  return { moved, skipped };
}

/** Imports the lanes an older Collie kept in `ingress.json`. Its dedupe table is the event facts
 *  the database already holds; only the lanes are new. */
export function migrateLanes(db: Database, stateDir: string): number {
  const file = join(stateDir, "ingress.json");
  if (!existsSync(file) || db.query("SELECT 1 FROM imported WHERE kind = 'lanes' AND store = ? AND key = ?").get(stateDir, "ingress.json")) return 0;
  let data: Json;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return 0; }
  const lanes = (Array.isArray(data?.lanes) ? data.lanes : []) as [string, Json][];
  db.transaction(() => {
    saveLanes(db, lanes);
    expectRows(db, file, "SELECT COUNT(*) AS n FROM lanes", [], lanes.length);
    db.run("INSERT INTO imported (kind, store, key, at) VALUES ('lanes', ?, 'ingress.json', ?)", stateDir, new Date().toISOString());
  })();
  supersede(file);
  return lanes.length;
}

/** The dotfiles an older Collie kept a pass's state in, by the pass each one is now. */
const PASS_FILES: Record<string, string> = {
  ".assistant-settings.json": "assistant-settings",
  ".reactions.json": "reactions",
  ".autopilot.json": "autopilot",
  ".feedback.json": "feedback",
  ".newslog.json": "newslog",
  ".machines.json": "machines",
  ".reach.json": "reach",
  ".seen.json": "seen",
  ".held.json": "held",
  ".news.json": "news",
  ".retries.json": "retries",
  ".home.json": "home",
};

/** Imports the pass state an older Collie kept as dotfiles in one directory. A pass this import
 *  already brought in stays as the database has it. */
export function migratePassState(db: Database, dir: string, files: Record<string, string> = PASS_FILES): number {
  let moved = 0;
  for (const [file, pass] of Object.entries(files)) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    if (db.query("SELECT 1 FROM imported WHERE kind = 'pass' AND store = ? AND key = ?").get(dir, pass)) continue;
    let data: Json;
    try { data = JSON.parse(readFileSync(path, "utf8")); } catch { continue; }
    // The news log was a list of lines; a pass's state is an object of keys.
    const state = pass === "newslog"
      ? { entries: Array.isArray(data) ? data : [] }
      : (data && typeof data === "object" && !Array.isArray(data) ? data : {});
    db.transaction(() => {
      writePassState(db, pass, state);
      expectRows(db, path, "SELECT COUNT(*) AS n FROM pass_state WHERE pass = ?", [pass], Object.keys(state).length);
      db.run("INSERT INTO imported (kind, store, key, at) VALUES ('pass', ?, ?, ?)", dir, pass, new Date().toISOString());
    })();
    supersede(path);
    moved++;
  }
  return moved;
}

/** Imports what an older Collie kept as files: its history when the database holds none, and every
 *  task list and artifact list it does not hold yet. Safe to run again — a file the database already
 *  answers for is left alone — so a start and `collie service migrate` do the same thing. */
/** The notifications an older Collie left in `<state>/notifications`: one row each, still waiting
 *  to be told. */
export function migrateNotifications(db: Database, stateDir: string): number {
  const dir = join(stateDir, "notifications");
  let names: string[];
  try { names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort(); } catch { return 0; }
  let moved = 0;
  for (const name of names) {
    let note: Json;
    try { note = JSON.parse(readFileSync(join(dir, name), "utf8")); } catch { continue; }
    const id = String(note?.id ?? name.slice(0, -5));
    db.run("INSERT OR IGNORE INTO pass_state (pass, scope, key, value, at) VALUES ('notifications', '', ?, ?, ?)",
      id, JSON.stringify({ ...note, id }), new Date().toISOString());
    supersede(join(dir, name));
    moved++;
  }
  return moved;
}

export function migrateState(db: Database, stateDir: string, taskStoreDir?: string): { history: number; lists: number; artifacts: number; lanes: number; passes: number; notifications: number; skipped: string[] } {
  const history = db.query("SELECT 1 FROM facts LIMIT 1").get() ? 0 : migrateLedger(db, join(stateDir, "ledger.json"));
  const lists = migrateTaskLists(db, taskStoreDir);
  const artifacts = migrateArtifacts(db);
  const lanes = migrateLanes(db, stateDir);
  const notifications = migrateNotifications(db, stateDir);
  const home = process.env.HOME || homedir();
  const storeDir = storeRoot(taskStoreDir, db).dir;
  const passes = migratePassState(db, storeDir)
    + migratePassState(db, join(storeDir.replace(/\/+$/, ""), ".."), { "cli-check.json": "cli-check" })
    + migratePassState(db, join(home, ".config", "herdr-app", "data", "backups"), { ".last.json": "backups" });
  return { history, lists: lists.moved, artifacts: artifacts.moved, lanes, passes, notifications, skipped: [...lists.skipped, ...artifacts.skipped] };
}

/** Replaces what the database holds with a dump: `collie service export`, or the `collie-state.json` a
 *  backup holds. Every table in one transaction, so a restore is whole or not at all. */
export function importState(db: Database, tables: Json): number {
  if (!tables || typeof tables !== "object" || Array.isArray(tables)) throw new Error("a state dump is a table per key");
  const known = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
  for (const name of Object.keys(tables)) {
    if (!known.includes(name)) throw new Error(`this dump holds a table this Collie does not have: ${name}`);
  }
  let rows = 0;
  db.transaction(() => {
    for (const name of known) db.run(`DELETE FROM ${name}`);
    for (const name of known) {
      for (const row of (tables[name] ?? []) as Json[]) {
        const columns = Object.keys(row);
        db.run(`INSERT INTO ${name} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...columns.map((column) => row[column] as string | number | null));
        rows++;
      }
    }
  })();
  return rows;
}
