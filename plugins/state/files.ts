// The service's own state files. IO only: what a document contains is decided elsewhere.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Ingress } from "../../kernel/ingress.ts";

type Json = Record<string, any>;

/** Writes a document whole or not at all: a reader never sees a partial file. */
export function writeJsonAtomic(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

export function projectIngress(stateDir: string, ingress: Ingress): void {
  writeJsonAtomic(join(stateDir, "ingress.json"), ingress.snapshot());
}

export function projectQueue(stateDir: string, facts: Json): void {
  writeJsonAtomic(join(stateDir, "queue.json"), facts);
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
export function notify(stateDir: string, id: string, title: string, body: string): void {
  const directory = join(stateDir, "notifications");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${id}.json`);
  if (existsSync(path)) return;
  writeJsonAtomic(path, { id, title, body });
}

/** Where the person's settings live: the vendored task CLI's own override, else Collie's. */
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

/** A Space's policy, or the one every Space shares, as the Coordinator reads it. */
export function readPolicy(stateDir: string, space: string): string {
  for (const path of [join(stateDir, "policy", `${space}.md`), join(stateDir, "policy.md")]) {
    try { return readFileSync(path, "utf8").slice(0, 2000); } catch {}
  }
  return "";
}
