// The service's ledger file: what the kernel's Ledger holds, kept as one atomic document. IO only;
// the rules of the history are the kernel's.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Ledger, type Entry } from "../../kernel/ledger.ts";
import { writeJsonAtomic } from "./files.ts";

/** What a task layer's messages said they came from before the task layer was Collie's own, and
 *  what they say now. A Decision's key was derived from it (`<source>:<message key>`), so both move. */
const OLD_SOURCE = "herdr-task";
const SOURCE = "collie";

/** Rewrites a history written under the old namespace, in place. Returns whether anything moved;
 *  a history that says nothing old is left exactly as it is. */
function migrate(entries: Entry[]): boolean {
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

/** Opens the ledger at `path` — a new one when it is not there — and writes it whole after every
 *  append that stuck. A file that is not a version 1 ledger is refused, not repaired. */
export function openLedger(path: string): Ledger {
  const file = resolve(path);
  let entries: Entry[] = [];
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved.version !== 1 || !Array.isArray(saved.entries)) throw new Error("invalid collie ledger");
    entries = saved.entries;
  }
  const write = (next: Entry[]): void => {
    mkdirSync(dirname(file), { recursive: true });
    writeJsonAtomic(file, { version: 1, entries: next });
  };
  const ledger = new Ledger(entries, write, file);
  // A history from before the rename is rewritten once, so its keys keep meeting the new ones.
  if (migrate(entries)) write(entries);
  return ledger;
}
