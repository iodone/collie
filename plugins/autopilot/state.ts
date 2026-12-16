// Autopilot's state file, read: what applies in a space. IO only; the rules are the kernel's.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { directionOf, everywhereDefault, migrate, resolve, triggerOf } from "../../kernel/autopilot.ts";
import { bare } from "../../kernel/settings.ts";
import type { Json } from "../../kernel/assistant-settings.ts";
import type { StoreRoot } from "../task/store.ts";

/** (on, schedule words, direction) of the space's Autopilot; (false, "", "") when it can't be read. */
export function autopilotOf(input: { root: StoreRoot; space: string | null | undefined; cfg: Json; now: number }): [boolean, string, string] {
  try {
    let d: Json = {};
    try { d = JSON.parse(readFileSync(join(input.root.dir, ".autopilot.json"), "utf8")); } catch { d = {}; }
    if (!d || typeof d !== "object" || Array.isArray(d)) d = {};
    d.spaces ??= {};
    migrate(d);
    const everywhere = (d.everywhere ??= {}) as Json;
    for (const [key, value] of Object.entries(everywhereDefault(input.now))) everywhere[key] ??= value;
    const space = input.space ? bare(input.space) : null;
    const eff = resolve({ d, a: space ? (d.spaces as Json)[space] ?? null : null, space, cfg: input.cfg, now: input.now });
    return [eff.on, triggerOf(eff), directionOf(space, input.cfg)];
  } catch { // never stops a session's start
    return [false, "", ""];
  }
}

// ---- the state file, written under its lock; the heartbeat file ---------------------------

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { OLD_STARTERS, STARTER } from "../../kernel/autopilot-text.ts";
import { withLock } from "../task/store.ts";

/** Everywhere's heartbeat file from before Settings kept it (read while Settings has none). */
export const heartbeatPath = (home: string): string =>
  join(process.env.HERDR_AUTOPILOT_HOME ?? join(home, ".config", "herdr-core", "autopilot"), "everywhere.md");

/** The heartbeat file's words, or null when there is none. */
export function heartbeatWords(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Everywhere's file: written with the starter when missing (make), or when it still holds an
 *  earlier version's starter, never edited (that one kept beside it as everywhere.md.bak). The
 *  person's own words are never touched. */
export function ensureHeartbeat(home: string, make = true): string {
  const path = heartbeatPath(home);
  const words = heartbeatWords(path);
  const old = words !== null && OLD_STARTERS.some((starter) => starter.trim() === words.trim()) && words !== STARTER;
  if (old || (make && words === null)) {
    mkdirSync(dirname(path), { recursive: true });
    if (old) writeFileSync(`${path}.bak`, words!);
    writeFileSync(`${path}.${process.pid}.tmp`, STARTER);
    renameSync(`${path}.${process.pid}.tmp`, path);
  }
  return path;
}

/** The autopilot state, read as it is. */
export function readState(root: StoreRoot): Json {
  try {
    const value = JSON.parse(readFileSync(join(root.dir, ".autopilot.json"), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** The state, locked: corrected as the vendored command corrects it (a space's own schedule and
 *  events from version 1 go, Everywhere's defaults fill in), written back when `write`. */
export function withState<T>(input: { root: StoreRoot; now: number; write?: boolean }, body: (d: Json) => T | Promise<T>): Promise<T> {
  return withLock(join(input.root.dir, ".autopilot.json"), async () => {
    const d = readState(input.root);
    d.spaces ??= {};
    migrate(d);
    const everywhere = (d.everywhere ??= {}) as Json;
    for (const [key, value] of Object.entries(everywhereDefault(input.now))) everywhere[key] ??= value;
    const out = await body(d);
    if (input.write !== false) {
      try {
        writeFileSync(`${join(input.root.dir, ".autopilot.json")}.tmp`, JSON.stringify(d, null, 1));
        renameSync(`${join(input.root.dir, ".autopilot.json")}.tmp`, join(input.root.dir, ".autopilot.json"));
      } catch { /* read-only */ }
    }
    return out;
  });
}

/** Whether Autopilot is on in any space here. */
export const anyOn = (d: Json): boolean => Object.values(d.spaces ?? {}).some((record) => (record as Json)?.on);
