// One-shot import of the files the database replaced. IO only; what a file means is decided
// elsewhere.

import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { identityOf, type Entry, type Kind } from "../../kernel/ledger.ts";
import { openStore, storePath, storeRoot } from "../task/store.ts";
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

/** Imports a `ledger.json` into the database's facts table, oldest entry first, moving a history
 *  written under the old namespace on the way. Returns how many entries came in. */
export function migrateLedger(db: Database, file: string): number {
  if (!existsSync(file)) return 0;
  if (db.query("SELECT 1 FROM facts LIMIT 1").get()) throw new Error("this database already holds a history");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  if (saved.version !== 1 || !Array.isArray(saved.entries)) throw new Error(`invalid collie ledger: ${file}`);
  const entries = saved.entries as Entry[];
  moveNamespace(entries);
  openLedger(db, file).appendMany(entries.map(({ kind, payload }) => ({ kind: kind as Kind, payload: payload as Json })));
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
      const store = openStore(root, { folder, kind: data.kind ?? "folder", name: data.name ?? basename(folder), common: null });
      Object.assign(store.data, data, { folder: store.loc.folder, kind: store.loc.kind, name: store.loc.name });
      store.dirty = true;
      store.close(true);
      moved++;
    } catch { skipped.push(name); }
  }
  return { moved, skipped };
}

/** Imports what an older Collie kept as files: its history when the database holds none, and every
 *  task list it does not hold yet. Safe to run again — a file the database already answers for is
 *  left alone — so a start and `collie state migrate` do the same thing. */
export function migrateState(db: Database, stateDir: string, taskStoreDir?: string): { history: number; lists: number; skipped: string[] } {
  const history = db.query("SELECT 1 FROM facts LIMIT 1").get() ? 0 : migrateLedger(db, join(stateDir, "ledger.json"));
  const lists = migrateTaskLists(db, taskStoreDir);
  return { history, lists: lists.moved, skipped: lists.skipped };
}
