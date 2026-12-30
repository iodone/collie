// The one log sink: `~/.local/state/collie/logs/<UTC+8 date>/` with `service.jsonl`,
// `mod-<name>.jsonl` and `crashes.jsonl`. The service writes directly; mods and scripts write
// through `collie log write` (the service's /log/write route), and when the service is down the CLI
// drops one file per record into `logs/incoming/`, which the next service tick merges. Files are
// capped, rotated and pruned on the existing service tick. IO only; the record shape lives in
// core/log.js.

import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { buildRecord, stripAnsi } from "../core/log.js";

type Json = Record<string, any>;

export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
export const INCOMING_MAX = 500;
export const RETENTION_DAYS = 14;
export const TOTAL_MAX_BYTES = 256 * 1024 * 1024;
/** Logs are partitioned by UTC+8 calendar day, independent of the host timezone. */
export const LOG_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOG_FILE_RE = /\.jsonl(?:\.\d+)?$/;

export type LoggerDefaults = {
  source?: string;
  component?: string;
  version?: string;
  pid?: number | null;
  os?: string | null;
  surface?: string | null;
  now?: () => Date;
};

export type Logger = {
  record(input: Json, extra?: LoggerDefaults): Json;
  info(event: string, fields?: Json): Json;
  warn(event: string, fields?: Json): Json;
  error(event: string, fields?: Json, error?: unknown): Json;
  crash(event: string, error: unknown, fields?: Json): Json;
};

let cachedVersion: string | null = null;

/** Collie's installed version, from COLLIE_VERSION, the install manifest, or the checkout. */
export function collieVersion(): string {
  if (process.env.COLLIE_VERSION) return process.env.COLLIE_VERSION;
  if (cachedVersion) return cachedVersion;
  const appHome = process.env.HERDR_APP_HOME ?? join(homedir(), ".config", "herdr-app");
  const candidates = [join(appHome, "installed.collie.json"), resolve(import.meta.dir, "..", "addons.json")];
  for (const path of candidates) {
    try {
      const value = JSON.parse(readFileSync(path, "utf8"));
      if (value && typeof value.version === "string" && value.version) return (cachedVersion = value.version);
    } catch { /* try the next */ }
  }
  return (cachedVersion = "unknown");
}

export function logDir(stateDir: string): string {
  return join(stateDir, "logs");
}

/** UTC+8 calendar day (`YYYY-MM-DD`) for a record timestamp, epoch ms, or Date. */
export function logDateKey(value: unknown = Date.now()): string {
  let at = Number.NaN;
  if (value instanceof Date) at = value.getTime();
  else if (typeof value === "number") at = value;
  else if (typeof value === "string") at = Date.parse(value);
  if (!Number.isFinite(at)) at = Date.now();
  return new Date(at + LOG_TZ_OFFSET_MS).toISOString().slice(0, 10);
}

export function dayLogDir(stateDir: string, date = logDateKey()): string {
  return join(logDir(stateDir), date);
}

/** Absolute path of the current day's file for one sink name, e.g. `service.jsonl`. */
export function currentLogFile(stateDir: string, name = "service.jsonl"): string {
  return join(dayLogDir(stateDir), name);
}

export function incomingDir(stateDir: string): string {
  return join(logDir(stateDir), "incoming");
}

/** Which JSONL file a record belongs in, by its source. */
export function logFileFor(record: Json): string {
  if (record.source === "crash") return "crashes.jsonl";
  if (typeof record.source === "string" && record.source.startsWith("mod:")) {
    const name = stripAnsi(record.source).slice(4).replace(/[^a-zA-Z0-9._-]+/g, "_") || "unknown";
    return `mod-${name}.jsonl`;
  }
  return "service.jsonl";
}

/** Complete a record's fixed keys for this machine, keeping every value the caller supplied. */
export function normalizeRecord(input: Json, defaults: LoggerDefaults = {}): Json {
  const record = buildRecord(input, {
    source: defaults.source ?? "service",
    component: defaults.component,
    version: defaults.version ?? collieVersion(),
    pid: defaults.pid === undefined ? process.pid : defaults.pid,
    os: defaults.os === undefined ? process.platform : defaults.os,
    surface: defaults.surface === undefined ? "service" : defaults.surface,
    now: defaults.now,
  });
  if (!record.version || record.version === "unknown") record.version = collieVersion();
  if (!record.os) record.os = process.platform;
  if (!record.surface) record.surface = defaults.surface ?? "service";
  return record;
}

export function logRelPathFor(record: Json): string {
  return `${logDateKey(record.ts)}/${logFileFor(record)}`;
}

export function appendRecord(stateDir: string, record: Json): string {
  const dir = dayLogDir(stateDir, logDateKey(record.ts));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, logFileFor(record));
  appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
  return path;
}

/** A logger bound to one emitter (the service, or a crash record's component). */
export function createLogger(stateDir: string, options: LoggerDefaults = {}): Logger {
  const defaults: LoggerDefaults = {
    source: options.source ?? "service",
    component: options.component ?? options.source ?? "service",
    version: options.version ?? collieVersion(),
    pid: options.pid === undefined ? process.pid : options.pid,
    os: options.os === undefined ? process.platform : options.os,
    surface: options.surface ?? "service",
    now: options.now,
  };
  const write = (input: Json, extra: LoggerDefaults = {}, error?: unknown): Json => {
    const payload: Json = { ...input };
    if (error !== undefined) {
      payload.error = error;
      if (payload.msg === undefined && payload.message === undefined) {
        const message = error instanceof Error
          ? error.message
          : error && typeof error === "object" && typeof (error as Json).message === "string"
            ? (error as Json).message
            : String(error);
        payload.msg = message;
      }
    }
    const record = normalizeRecord(payload, { ...defaults, ...extra });
    try { appendRecord(stateDir, record); } catch { /* a log write must never turn a handled error into a crash */ }
    return record;
  };
  return {
    record: (input, extra = {}) => write(input, extra),
    info: (event, fields = {}) => write({ ...fields, event, level: fields.level ?? "info" }),
    warn: (event, fields = {}) => write({ ...fields, event, level: fields.level ?? "warn" }),
    error: (event, fields = {}, error?: unknown) => {
      if (error === undefined && (fields instanceof Error || typeof fields === "string")) {
        return write({ event, level: "error" }, {}, fields);
      }
      const base = fields && typeof fields === "object" && !Array.isArray(fields) ? fields : {};
      return write({ ...base, event, level: base.level ?? "error" }, {}, error);
    },
    crash: (event, error, fields = {}) => write(
      { ...fields, event, level: fields.level ?? "error", source: "crash" },
      { component: fields.component ?? defaults.component ?? defaults.source },
      error,
    ),
  };
}

/** One record per file in `logs/incoming/`: the fallback when the service (and its CLI route) is down. */
export function writeIncoming(stateDir: string, input: Json, defaults: LoggerDefaults = {}): string {
  const dir = incomingDir(stateDir);
  mkdirSync(dir, { recursive: true });
  if (readdirSync(dir).length >= INCOMING_MAX) {
    throw new Error(`log incoming spool is full (${INCOMING_MAX} records); dropping record`);
  }
  const record = normalizeRecord(input, { source: input.source ?? "service", surface: input.surface ?? "cli", ...defaults });
  const name = `${Date.now()}-${process.pid}-${randomBytes(4).toString("hex")}.json`;
  const path = join(dir, name);
  // Write a temp file in the same folder and rename it into place: mergeIncoming never sees a
  // half-written record, and a merge running at the same time never deletes one mid-write.
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o644 });
  renameSync(tmp, path);
  return path;
}

/** Append every readable spooled incoming file to the sink and remove it. Returns how many were
 *  merged. Unreadable files stay in the spool for inspection instead of being deleted. */
export function mergeIncoming(stateDir: string): number {
  const dir = incomingDir(stateDir);
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return 0;
  }
  let merged = 0;
  for (const name of names) {
    const path = join(dir, name);
    let raw: Json | Json[];
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    let remove = true;
    const items = Array.isArray(raw) ? raw : [raw];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const source = typeof item.source === "string" && item.source ? item.source : "service";
      try {
        appendRecord(stateDir, normalizeRecord(item, { source, surface: item.surface ?? "cli" }));
        merged += 1;
      } catch {
        remove = false;
        // Keep only the records that were not written, so a retry cannot duplicate the prefix.
        const remaining = items.slice(index);
        try {
          const tmp = join(dir, `.${name}.tmp`);
          writeFileSync(tmp, `${JSON.stringify(remaining)}\n`, { mode: 0o644 });
          renameSync(tmp, path);
        } catch { /* the original spool file stays as it was */ }
        break;
      }
    }
    if (remove) rmSync(path, { force: true });
  }
  return merged;
}

/** A size cap per JSONL file: over the cap, the file becomes `<name>.1` (replacing the old one). */
export function rotateLogs(stateDir: string, maxBytes = DEFAULT_MAX_BYTES): string[] {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return [];
  const root = logDir(stateDir);
  let dates: string[];
  try { dates = readdirSync(root).filter((name) => DAY_RE.test(name)).sort(); } catch { return []; }
  const rotated: string[] = [];
  for (const date of dates) {
    const dir = join(root, date);
    let names: string[];
    try { names = readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort(); } catch { continue; }
    for (const name of names) {
      const path = join(dir, name);
      let size = 0;
      try { size = statSync(path).size; } catch { continue; }
      if (size <= maxBytes) continue;
      const backup = `${path}.1`;
      rmSync(backup, { force: true });
      renameSync(path, backup);
      rotated.push(`${date}/${name}`);
    }
  }
  return rotated;
}

/** Migrate the old flat `logs/*.jsonl` and `service.log` into daily folders; idempotent. */
export function migrateLegacyLogs(stateDir: string): { records: number; removed: string[] } {
  const root = logDir(stateDir);
  const removed: string[] = [];
  let records = 0;
  let entries: Dirent[] = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { /* no logs dir yet */ }
  for (const entry of entries) {
    if (!entry.isFile() || !LOG_FILE_RE.test(entry.name)) continue;
    const path = join(root, entry.name);
    let text = "";
    let fallbackTs = new Date().toISOString();
    try {
      text = readFileSync(path, "utf8");
      fallbackTs = new Date(statSync(path).mtimeMs).toISOString();
    } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let record: Json;
      try { record = JSON.parse(line); } catch { continue; }
      if (!record || typeof record !== "object" || Array.isArray(record)) continue;
      if (!record.ts) record.ts = fallbackTs;
      try { appendRecord(stateDir, record); records += 1; } catch { /* keep legacy file if a record failed */ }
    }
    rmSync(path, { force: true });
    removed.push(entry.name);
  }
  const legacyService = join(stateDir, "service.log");
  try {
    const text = readFileSync(legacyService, "utf8");
    const fallbackTs = new Date(statSync(legacyService).mtimeMs).toISOString();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      appendRecord(stateDir, normalizeRecord({
        ts: fallbackTs,
        level: "info",
        event: "service.legacy_stdout",
        source: "service",
        component: "service",
        surface: "service",
        msg: line,
      }));
      records += 1;
    }
    rmSync(legacyService, { force: true });
    removed.push("service.log");
  } catch { /* no legacy service.log */ }
  try {
    const settingsLog = join(stateDir, "settings-page.log");
    if (statSync(settingsLog).isFile()) {
      rmSync(settingsLog, { force: true });
      removed.push("settings-page.log");
    }
  } catch { /* no legacy settings-page.log */ }
  return { records, removed };
}

/** Keep 14 UTC+8 days and cap the whole sink; oldest day folders are removed first. */
export function pruneLogs(stateDir: string, options: { keepDays?: number; totalBytes?: number; now?: number } = {}): string[] {
  const keepDays = options.keepDays ?? RETENTION_DAYS;
  const totalBytes = options.totalBytes ?? TOTAL_MAX_BYTES;
  const now = options.now ?? Date.now();
  const root = logDir(stateDir);
  const today = logDateKey(now);
  const cutoff = logDateKey(now - Math.max(0, keepDays - 1) * DAY_MS);
  let dates: string[] = [];
  try { dates = readdirSync(root).filter((name) => DAY_RE.test(name)).sort(); } catch { return []; }
  const removed: string[] = [];
  const remaining: string[] = [];
  for (const date of dates) {
    if (date < cutoff) {
      rmSync(join(root, date), { recursive: true, force: true });
      removed.push(date);
    } else remaining.push(date);
  }
  if (totalBytes > 0 && remaining.length) {
    const sizeOf = (date: string): number => {
      const dir = join(root, date);
      let total = 0;
      try {
        for (const name of readdirSync(dir)) {
          try { total += statSync(join(dir, name)).size; } catch { /* skip */ }
        }
      } catch { /* skip */ }
      return total;
    };
    const sizes = new Map(remaining.map((date) => [date, sizeOf(date)]));
    let total = [...sizes.values()].reduce((sum, value) => sum + value, 0);
    for (const date of [...remaining]) {
      if (total <= totalBytes || date === today) break;
      rmSync(join(root, date), { recursive: true, force: true });
      removed.push(date);
      total -= sizes.get(date) ?? 0;
      sizes.delete(date);
    }
  }
  return removed;
}

/** Every record in the sink (including rotated files), oldest first; optionally since an epoch ms. */
export function readRecords(stateDir: string, options: { since?: number } = {}): Json[] {
  const root = logDir(stateDir);
  const sinceDate = options.since !== undefined ? logDateKey(options.since) : null;
  const files: string[] = [];
  let dates: string[] = [];
  try { dates = readdirSync(root).filter((name) => DAY_RE.test(name)).sort(); } catch { /* no logs yet */ }
  for (const date of dates) {
    if (sinceDate && date < sinceDate) continue;
    const dir = join(root, date);
    let names: string[] = [];
    try { names = readdirSync(dir).filter((name) => LOG_FILE_RE.test(name)).sort(); } catch { continue; }
    for (const name of names) files.push(join(dir, name));
  }
  // Flat files are read too so a sink not yet migrated still answers the same query.
  try {
    for (const name of readdirSync(root).filter((name) => LOG_FILE_RE.test(name)).sort()) {
      files.push(join(root, name));
    }
  } catch { /* no legacy files */ }
  const rows: { record: Json; index: number }[] = [];
  let index = 0;
  for (const path of files) {
    let text = "";
    try { text = readFileSync(path, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let record: Json;
      try { record = JSON.parse(line); } catch { continue; }
      if (!record || typeof record !== "object" || Array.isArray(record)) continue;
      if (options.since !== undefined) {
        const at = Date.parse(record.ts);
        if (!Number.isFinite(at) || at < options.since) continue;
      }
      rows.push({ record, index: index++ });
    }
  }
  rows.sort((left, right) => {
    const a = Date.parse(left.record.ts);
    const b = Date.parse(right.record.ts);
    return (Number.isFinite(a) ? a : 0) - (Number.isFinite(b) ? b : 0) || left.index - right.index;
  });
  return rows.map((row) => row.record);
}

export function isCrashRecord(record: Json): boolean {
  return record.source === "crash" || record.error_class !== undefined || record.level === "error" || record.level === "fatal";
}

const crashTime = (value: unknown): number => {
  const at = Date.parse(String(value ?? ""));
  return Number.isFinite(at) ? at : Number.NaN;
};
const crashEarlier = (left: unknown, right: unknown): boolean => {
  const a = crashTime(left);
  const b = crashTime(right);
  if (Number.isFinite(a) && Number.isFinite(b)) return a < b;
  return String(left ?? "") < String(right ?? "");
};
const crashLater = (left: unknown, right: unknown): boolean => {
  const a = crashTime(left);
  const b = crashTime(right);
  if (Number.isFinite(a) && Number.isFinite(b)) return a >= b;
  return String(left ?? "") >= String(right ?? "");
};

/** Crash records deduped by fingerprint, with count/first_seen/last_seen: the reader owns counts. */
export function crashGroups(records: Json[]): Json[] {
  const groups = new Map<string, Json>();
  for (const record of records) {
    if (!isCrashRecord(record)) continue;
    const fingerprint = String(record.fingerprint ?? "");
    if (!fingerprint) continue;
    const at = String(record.ts ?? "");
    const group = groups.get(fingerprint);
    if (!group) {
      groups.set(fingerprint, {
        fingerprint,
        count: 1,
        first_seen: at,
        last_seen: at,
        error_class: record.error_class ?? null,
        component: record.component ?? record.source ?? null,
        event: record.event ?? null,
        msg: record.msg ?? null,
      });
      continue;
    }
    group.count += 1;
    if (crashEarlier(at, group.first_seen)) group.first_seen = at;
    if (crashLater(at, group.last_seen)) {
      group.last_seen = at;
      group.error_class = record.error_class ?? group.error_class;
      group.component = record.component ?? group.component;
      group.event = record.event ?? group.event;
      group.msg = record.msg ?? group.msg;
    }
  }
  return [...groups.values()].sort((left, right) => right.count - left.count
    || (crashTime(right.last_seen) || 0) - (crashTime(left.last_seen) || 0)
    || String(right.last_seen).localeCompare(String(left.last_seen)));
}

type ProcessLike = {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  exit?(code: number): void;
};

/**
 * uncaughtException / unhandledRejection → crash records, then exit(1) so the supervisor restarts
 * the process (the same terminate-and-restart behavior Node/Bun had before this handler existed).
 * Returns the disposer.
 */
export function installCrashHandlers(logger: Logger, options: { proc?: ProcessLike; exitOnCrash?: boolean } = {}): () => void {
  const proc = options.proc ?? (process as unknown as ProcessLike);
  const exitOnCrash = options.exitOnCrash ?? true;
  const onUncaught = (error: unknown): void => {
    try { logger.crash("uncaughtException", error, { level: "fatal" }); } catch { /* still exit below */ }
    if (exitOnCrash) proc.exit?.(1);
  };
  const onRejection = (reason: unknown): void => {
    try { logger.crash("unhandledRejection", reason, { level: "error" }); } catch { /* the handler itself must stay safe */ }
    if (exitOnCrash) proc.exit?.(1);
  };
  proc.on("uncaughtException", onUncaught);
  proc.on("unhandledRejection", onRejection);
  return () => {
    proc.off?.("uncaughtException", onUncaught);
    proc.off?.("unhandledRejection", onRejection);
  };
}
