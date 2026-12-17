// Bodies an older Collie wrote to disk, moved into the facts that carry the Messages. IO only.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { factRef } from "../../kernel/message-shape.ts";

type Json = Record<string, any>;

/** Where an older Collie kept Message and Event bodies. */
const BODY_DIRS = ["tickets", "replies", "turns", "receipts", "event-bodies", "intake"];

/** Whether this state directory still holds bodies an older Collie wrote next to the ledger. */
export function bodiesOnDisk(stateDir: string): boolean {
  return BODY_DIRS.some((name) => existsSync(join(stateDir, name)));
}

/**
 * Moves the bodies still on disk into the facts that carry the Messages, and deletes the files.
 *
 * Every body is checked against the digest its Message recorded; one that does not match, or whose
 * file is gone, is left alone and reported. A Receipt's file is not a body: the receipt fact holds
 * it, so the Message's ref is repointed at that fact.
 */
export function importBodies(db: Database, stateDir: string): { moved: number; left: string[] } {
  const facts = db.query("SELECT seq, kind, id, body FROM facts WHERE kind IN ('message', 'event') ORDER BY seq")
    .all() as { seq: number; kind: string; id: string; body: string }[];
  const update = db.query("UPDATE facts SET body = ? WHERE seq = ?");
  const left: string[] = [];
  let moved = 0;
  for (const row of facts) {
    const fact = JSON.parse(row.body) as Json;
    const ref = typeof fact.data_ref === "string" ? fact.data_ref : "";
    if (!ref.startsWith("/")) continue;
    if (!existsSync(ref)) { left.push(ref); continue; }
    const content = readFileSync(ref, "utf8");
    if (`sha256:${createHash("sha256").update(content).digest("hex")}` !== fact.data_digest) { left.push(ref); continue; }
    const receipt = /\/receipts\/(rc_[0-9a-z]+)\.json$/.exec(ref);
    if (receipt) fact.data_ref = factRef("receipt", receipt[1]);
    else { fact.content = content; fact.data_ref = factRef(row.kind, row.id); }
    update.run(JSON.stringify(fact), row.seq);
    rmSync(ref);
    moved++;
  }
  for (const name of BODY_DIRS) {
    const dir = join(stateDir, name);
    if (existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
  }
  return { moved, left };
}
