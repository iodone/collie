// The service's own state files. IO only: what a document contains is decided elsewhere.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Database } from "bun:sqlite";
import { readPassState, writePassState } from "./pass-state.ts";

type Json = Record<string, any>;

/** Writes a document whole or not at all: a reader never sees a partial file. */
export function writeJsonAtomic(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

export function outcomePath(stateDir: string, kind: "reply" | "commit", turnId: string): string {
  return join(stateDir, "outcomes", `${kind}-${createHash("sha256").update(turnId).digest("hex")}.json`);
}

export function readOutcome(stateDir: string, kind: "reply" | "commit", turnId: string): Json | null {
  try { return JSON.parse(readFileSync(outcomePath(stateDir, kind, turnId), "utf8")); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export function writeOutcome(stateDir: string, kind: "reply" | "commit", turnId: string, outcome: Json): void {
  const path = outcomePath(stateDir, kind, turnId);
  mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomic(path, outcome);
}

/** One notification per id: the file existing is what "already told" means. */
export function notify(db: Database, id: string, title: string, body: string): void {
  const pending = readPassState(db, "notifications");
  if (id in pending) return;
  pending[id] = { id, title, body };
  writePassState(db, "notifications", pending);
}

/** What is waiting to be told, taken: a notification is shown once, whoever asks first. */
export function takeNotifications(db: Database): Json[] {
  const pending = readPassState(db, "notifications");
  if (Object.keys(pending).length === 0) return [];
  writePassState(db, "notifications", {});
  return Object.values(pending);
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
