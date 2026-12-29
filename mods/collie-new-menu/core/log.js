// The one log record shape: fixed keys, ids, environment, and error normalization (stack,
// error_class, fingerprint). Pure: no I/O and no timers. The service and the CLI import this
// module, and bin/collie-sync copies it into every mod beside lib/log.js.
//
// Fingerprints are computed once, at the record site: error class + top normalized frames + the
// source (component), with numbers, paths and ids stripped so repeats collapse. Plain records get
// a fingerprint of event + source.

export const LOG_LEVELS = ["debug", "info", "warn", "error", "fatal"];
export const ID_KEYS = ["space", "task_ref", "decision_ref", "receipt_ref", "turn_id", "machine"];

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEX_ID_RE = /0x[0-9a-f]+|\b[0-9a-f]{16,}\b/gi;
const LONG_NUMBER_RE = /\b\d{5,}\b/g;
const PATH_RE = /(?:file:\/\/)?(?:[A-Za-z]:)?[\\/](?:[^\s():\\/]+[\\/])+[^\s():\\/]+/g;
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

/** Strip terminal control sequences from text bound for a record. */
export function stripAnsi(value) {
  return String(value ?? "").replace(ANSI_RE, "");
}

function fnv32(text, seed) {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** A deterministic 64-bit fingerprint in 16 hex digits, without BigInt or crypto. */
export function hashHex(text) {
  const value = String(text);
  const left = fnv32(value, 0x811c9dc5).toString(16).padStart(8, "0");
  const right = fnv32(value, 0x9e3779b9).toString(16).padStart(8, "0");
  return left + right;
}

/** Last two path segments, so user names, checkouts and temp folders never reach a record. */
export function shortPath(raw) {
  const clean = stripAnsi(raw).replace(/^file:\/\//i, "").replace(/[?#].*$/, "");
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  return parts.slice(-2).join("/");
}

export function errorClassOf(error) {
  if (error && typeof error === "object") {
    if (typeof error.name === "string" && error.name.trim()) return stripAnsi(error.name).trim();
    const constructorName = error.constructor && error.constructor.name;
    if (typeof constructorName === "string" && constructorName && constructorName !== "Object") return stripAnsi(constructorName);
  }
  return "Error";
}

/** Normalize a stack or error text into one field: short paths, masked ids, capped size. */
export function normalizeStack(stack) {
  const raw = stripAnsi(stack).replace(/\r\n?/g, "\n").trim();
  if (!raw) return "";
  const lines = raw.split("\n").slice(0, 40).map((line) => {
    let text = line.replace(/\s+$/, "");
    text = text.replace(PATH_RE, (match) => shortPath(match));
    text = text.replace(UUID_RE, "<id>").replace(HEX_ID_RE, "<id>").replace(LONG_NUMBER_RE, "<id>");
    return text.replace(/[ \t]+/g, " ").trim();
  });
  return lines.join("\n").slice(0, 4000);
}

/** Message with paths, ids and numbers masked: used when an error has no usable stack. */
export function normalizeMessage(message) {
  let text = stripAnsi(message).replace(/\r\n?/g, " ").replace(/\s+/g, " ").trim();
  text = text.replace(PATH_RE, (match) => shortPath(match).split("/").pop() || "file");
  text = text.replace(UUID_RE, "<id>").replace(HEX_ID_RE, "<id>").replace(LONG_NUMBER_RE, "<id>");
  return text.replace(/\d+/g, "#").slice(0, 240);
}

/** The top frames as `function@file`, with paths, line numbers, ids and digits removed. */
export function stackFrames(stack) {
  const lines = stripAnsi(stack).replace(/\r\n?/g, "\n").split("\n");
  const frames = [];
  for (const line of lines) {
    const text = line.trim();
    if (!text.startsWith("at ")) continue;
    let body = text.slice(3).trim();
    let fn = "";
    let location = body;
    if (body.endsWith(")") && body.lastIndexOf(" (") >= 0) {
      const split = body.lastIndexOf(" (");
      fn = body.slice(0, split).trim();
      location = body.slice(split + 2, -1).trim();
    }
    location = location.replace(/:\d+:\d+$/, "").replace(/:\d+$/, "");
    const base = shortPath(location).split("/").pop() || shortPath(location);
    const cleanFn = fn.replace(/^(?:async|new)\s+/, "")
      .replace(UUID_RE, "#").replace(HEX_ID_RE, "#").replace(/\d+/g, "#")
      .replace(/[<>\s]+/g, "").trim();
    const cleanBase = base.replace(UUID_RE, "#").replace(HEX_ID_RE, "#").replace(/\d+/g, "#");
    frames.push(cleanFn ? `${cleanFn}@${cleanBase}` : cleanBase);
    if (frames.length >= 3) break;
  }
  return frames;
}

export function normalizeError(error) {
  let errorClass = "Error";
  let message = "";
  let stack = "";
  if (error && typeof error === "object") {
    errorClass = errorClassOf(error);
    message = typeof error.message === "string"
      ? error.message
      : typeof error.error === "string" ? error.error : "";
    stack = typeof error.stack === "string" ? error.stack : "";
  } else if (typeof error === "string") {
    message = error;
    const match = /\b([A-Za-z_$][\w$]*(?:Error|Exception))\b/.exec(error);
    if (match) errorClass = match[1];
  } else if (error !== undefined && error !== null) {
    message = String(error);
  }
  if (!stack) stack = message ? `${errorClass}: ${message}` : errorClass;
  const normalized = normalizeStack(stack);
  return {
    error_class: stripAnsi(errorClass).trim() || "Error",
    message: stripAnsi(message),
    stack: normalized,
    frames: stackFrames(normalized || stack),
  };
}

/** Hash of error class + top frames (or normalized message) + source, digits/paths/ids stripped. */
export function fingerprintOf(input = {}) {
  const errorClass = normalizeMessage(input.error_class || "Error");
  const frames = Array.isArray(input.frames) && input.frames.length
    ? input.frames.map((frame) => normalizeMessage(frame)).filter(Boolean)
    : input.message ? [normalizeMessage(input.message)] : [];
  const source = normalizeMessage(input.source || "crash");
  return hashHex([errorClass, ...frames, source].join("|"));
}

function isoOf(now) {
  const value = typeof now === "function" ? now() : now ?? new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function errorFromInput(input) {
  const hasError = input.error !== undefined || input.error_class !== undefined || input.stack !== undefined
    || input.error_message !== undefined || input.error_name !== undefined;
  if (!hasError) return null;
  if (input.error !== undefined) {
    const normalized = normalizeError(input.error);
    const errorClass = stripAnsi(input.error_class ?? normalized.error_class).trim() || normalized.error_class;
    let stack = normalizeStack(input.stack ?? normalized.stack);
    if (!stack) stack = normalizeStack(errorClass);
    return {
      error_class: errorClass,
      stack,
      frames: stackFrames(stack),
      message: stripAnsi(input.msg ?? input.message ?? normalized.message ?? ""),
    };
  }
  let stack = normalizeStack(input.stack ?? input.error_message ?? "");
  let errorClass = input.error_class ?? input.error_name;
  if (!errorClass) {
    const first = String(stack).split("\n")[0] ?? "";
    const match = /^([A-Za-z_$][\w$]*(?:Error|Exception))\b/.exec(first);
    errorClass = match ? match[1] : "Error";
  }
  errorClass = stripAnsi(errorClass).trim() || "Error";
  const message = stripAnsi(input.msg ?? input.message ?? input.error_message ?? "");
  if (!stack) stack = normalizeStack(message ? `${errorClass}: ${message}` : errorClass);
  return { error_class: errorClass, stack, frames: stackFrames(stack), message };
}

/**
 * Build one uniform record. `defaults` supplies the emitter's source/version/pid/os/surface/now.
 * The fixed keys are always present; ids are null when not in play; error records carry
 * error_class, normalized stack and a fingerprint stable across paths, numbers and ids.
 */
export function buildRecord(input = {}, defaults = {}) {
  const error = errorFromInput(input);
  const source = stripAnsi(typeof input.source === "string" && input.source.trim() ? input.source : defaults.source ?? "service").trim() || "service";
  const component = stripAnsi(typeof input.component === "string" && input.component.trim()
    ? input.component
    : source === "crash" ? defaults.component ?? defaults.surface ?? "service" : source).trim();
  const event = stripAnsi(typeof input.event === "string" && input.event ? input.event : error ? "error" : "log");
  const rawLevel = typeof input.level === "string" ? input.level.toLowerCase() : "";
  const level = LOG_LEVELS.includes(rawLevel) ? rawLevel : error ? "error" : "info";
  const fingerprint = typeof input.fingerprint === "string" && input.fingerprint
    ? stripAnsi(input.fingerprint)
    : error
      ? fingerprintOf({ error_class: error.error_class, frames: error.frames, message: error.message, source: component })
      : hashHex([event, source].join("|"));
  const msg = input.msg ?? input.message ?? error?.message ?? (error ? input.error_message : undefined);
  const ts = typeof input.ts === "string" && input.ts
    ? stripAnsi(input.ts)
    : typeof input.ts === "number" && Number.isFinite(input.ts) ? new Date(input.ts).toISOString() : isoOf(defaults.now);
  const version = stripAnsi(typeof input.version === "string" && input.version ? input.version : defaults.version ?? "unknown");
  const record = {
    ts,
    level,
    event,
    fingerprint,
    source,
    version,
    pid: input.pid !== undefined ? input.pid : defaults.pid ?? null,
    ...Object.fromEntries(ID_KEYS.map((key) => [key, input[key] !== undefined && input[key] !== null
      ? typeof input[key] === "string" ? stripAnsi(input[key]) : input[key]
      : null])),
    os: typeof (input.os ?? defaults.os) === "string" ? stripAnsi(input.os ?? defaults.os) : input.os ?? defaults.os ?? null,
    surface: typeof (input.surface ?? defaults.surface) === "string" ? stripAnsi(input.surface ?? defaults.surface) : input.surface ?? defaults.surface ?? null,
    component,
  };
  if (error) {
    record.error_class = error.error_class;
    record.stack = error.stack;
  }
  if (msg !== undefined && msg !== null && String(msg) !== "") record.msg = stripAnsi(msg);
  const reserved = new Set([
    "ts", "level", "event", "fingerprint", "source", "version", "pid", "os", "surface", "component",
    "error", "error_class", "error_name", "error_message", "stack", "msg", "message", ...ID_KEYS,
  ]);
  for (const [key, value] of Object.entries(input)) {
    if (reserved.has(key) || value === undefined) continue;
    record[key] = typeof value === "string" ? stripAnsi(value) : value;
  }
  return record;
}
