// Reading a backup back into the database: a dump's tables, or the snapshot a backup round wrote.
// IO only; what a file means is decided elsewhere.

import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { SCHEMA_VERSION, upgradeSchema } from "./db.ts";

type Json = Record<string, any>;

/** Replaces what the database holds with a snapshot's tables: the file a backup round wrote with
 *  `VACUUM INTO`. One transaction, so a snapshot this Collie cannot take changes nothing. */
export function importDatabase(db: Database, file: string): number {
  if (!existsSync(file)) throw new Error(`no state snapshot at ${file}`);
  if (readFileSync(file).subarray(0, 15).toString("latin1") !== "SQLite format 3") throw new Error(`${file} is not a state snapshot`);
  const tables = (schema: string): string[] =>
    (db.query(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[]).map((row) => row.name);
  const columns = (schema: string, table: string): string[] =>
    (db.query(`SELECT name FROM ${schema}.pragma_table_info(?)`).all(table) as { name: string }[]).map((row) => row.name);
  db.run("ATTACH DATABASE ? AS snapshot", file);
  try {
    // A snapshot an older Collie wrote is brought up to this one before its tables are read, so
    // what it kept in a column this Collie no longer has is where this Collie keeps it.
    const version = Number((db.query("PRAGMA snapshot.user_version").get() as { user_version: number }).user_version);
    if (version > SCHEMA_VERSION) throw new Error(`this snapshot was written by a newer Collie (schema ${version}, this one reads ${SCHEMA_VERSION})`);
    if (version >= 1) upgradeSchema(db, "snapshot", version);
    let rows = 0;
    db.transaction(() => {
      // Tables are read in name order, which is not parent before child: the checks wait for the
      // commit, when every table is in.
      db.run("PRAGMA defer_foreign_keys = ON");
      const mine = tables("main");
      const theirs = tables("snapshot");
      for (const name of mine) {
        if (!theirs.includes(name)) throw new Error(`this snapshot has no ${name} table`);
        const own = columns("main", name);
        const held = columns("snapshot", name);
        // A snapshot an older Collie wrote has fewer columns, which stay what this Collie gives
        // them; one with a column this Collie does not have is not a snapshot it can read.
        const extra = held.filter((column) => !own.includes(column));
        if (extra.length) throw new Error(`this snapshot's ${name} table has columns this Collie does not: ${extra.join(", ")}`);
        const shared = own.filter((column) => held.includes(column));
        db.run(`DELETE FROM main.${name}`);
        db.run(`INSERT INTO main.${name} (${shared.join(", ")}) SELECT ${shared.join(", ")} FROM snapshot.${name}`);
        rows += Number((db.query(`SELECT COUNT(*) AS n FROM main.${name}`).get() as { n: number }).n);
      }
    })();
    return rows;
  } finally {
    db.run("DETACH DATABASE snapshot");
  }
}

export function importState(db: Database, tables: Json): number {
  if (!tables || typeof tables !== "object" || Array.isArray(tables)) throw new Error("a state dump is a table per key");
  const known = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
  // A dump an older Collie wrote may hold a table this one no longer has: it is not read.
  // An older dump kept a list's automations in a column of the list; they are rows of their own
  // now, and the list it read no longer has the column.
  const moved: Json[] = [];
  const lists = ((tables.task_lists ?? []) as Json[]).map((row) => {
    const { automations, ...rest } = row;
    (Array.isArray(automations) ? automations : []).forEach((automation, position) => moved.push({
      list_id: row.list_id, position, id: automation?.id ?? null, body: JSON.stringify(automation),
    }));
    return rest;
  });
  const rows = { ...tables, task_lists: lists };
  let count = 0;
  db.transaction(() => {
    db.run("PRAGMA defer_foreign_keys = ON");
    for (const name of known) db.run(`DELETE FROM ${name}`);
    for (const name of known) {
      for (const row of (rows[name] ?? []) as Json[]) {
        const columns = Object.keys(row);
        db.run(`INSERT INTO ${name} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...columns.map((column) => row[column] as string | number | null));
        count++;
      }
    }
    for (const row of moved) {
      db.run("INSERT INTO automations (list_id, position, id, body) VALUES (?, ?, ?, ?)", row.list_id, row.position, row.id, row.body);
      count++;
    }
  })();
  return count;
}
