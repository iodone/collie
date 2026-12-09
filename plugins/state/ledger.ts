// The service's ledger file: what the kernel's Ledger holds, kept as one atomic document. IO only;
// the rules of the history are the kernel's.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Ledger, type Entry } from "../../kernel/ledger.ts";
import { writeJsonAtomic } from "./files.ts";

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
  return new Ledger(entries, (next) => {
    mkdirSync(dirname(file), { recursive: true });
    writeJsonAtomic(file, { version: 1, entries: next });
  }, file);
}
