/**
 * Langfuse tracing for Collie's end-to-end path. Zero dependencies: spans are exported as
 * OTLP/HTTP JSON to `{LANGFUSE_BASE_URL}/api/public/otel/v1/traces` with Basic auth, the same
 * wire miergo uses. Without keys the module is a no-op — `withSpan` just runs the body.
 *
 * Configuration (first match wins):
 *   env  LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY / LANGFUSE_BASE_URL (or LANGFUSE_HOST)
 *   file ~/.config/collie/langfuse.env   `KEY=value` lines; the launchd service unit carries no
 *        environment of its own, so the installed service reads its keys from here
 *   env  COLLIE_TELEMETRY=off             hard switch
 *   env  COLLIE_TELEMETRY_ENV=<path>      another env file
 *
 * A trace is one API call (or one polled Event); spans nest through the call chain via
 * AsyncLocalStorage, so no signature changes are needed to instrument a layer.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type AttrValue = string | number | boolean;
export type Attrs = Record<string, AttrValue | null | undefined>;
export type ObservationType = "span" | "generation";

export interface SpanOptions {
  /** Start a new trace even when a span is already open. */
  root?: boolean;
  parent?: Span | null;
  type?: ObservationType;
}

interface OtlpAttribute { key: string; value: Record<string, unknown> }
interface SpanEvent { name: string; timeUnixNano: string; attributes: OtlpAttribute[] }
interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  type: ObservationType;
  startNs: bigint;
  endNs: bigint | null;
  attributes: Map<string, AttrValue>;
  events: SpanEvent[];
  status: { code: number; message?: string };
}

/** Epoch-anchored monotonic nanoseconds: wall clock for Langfuse, hrtime for durations. */
const epochBaseMs = Date.now();
const hrtimeBase = process.hrtime.bigint();
const nowNs = (): bigint => BigInt(epochBaseMs) * 1_000_000n + (process.hrtime.bigint() - hrtimeBase);

const MAX_CHARS = Number(process.env.COLLIE_TELEMETRY_MAX_CHARS ?? 8_000);
const BATCH_MAX = 64;
const FLUSH_MS = 2_000;
const TIMEOUT_MS = Number(process.env.LANGFUSE_TIMEOUT ?? 10_000);
const ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * Attribute names Langfuse reads for an observation. Everything else is exported under
 * `collie.*`, so a span attribute never collides with the OTel / Langfuse vocabulary.
 */
const LANGFUSE_ALIASES: Record<string, string> = {
  input: "langfuse.observation.input",
  output: "langfuse.observation.output",
  model: "gen_ai.request.model",
  input_tokens: "gen_ai.usage.input_tokens",
  output_tokens: "gen_ai.usage.output_tokens",
  total_tokens: "gen_ai.usage.total_tokens",
  session: "langfuse.session.id",
  user: "langfuse.user.id",
};

const truncate = (value: string): string => (value.length <= MAX_CHARS
  ? value
  : `${value.slice(0, MAX_CHARS)}… [truncated ${value.length - MAX_CHARS} chars]`);

const otlpValue = (value: AttrValue): Record<string, unknown> => {
  if (typeof value === "string") return { stringValue: truncate(value) };
  if (typeof value === "boolean") return { boolValue: value };
  return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
};
const otlpAttribute = (key: string, value: AttrValue): OtlpAttribute => ({ key, value: otlpValue(value) });

function parseEnvFile(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  if (!existsSync(path)) return values;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trimStart().startsWith("#")) continue;
    values[match[1]] = match[2].replace(/^"(.*)"$/s, "$1").replace(/^'(.*)'$/s, "$1");
  }
  return values;
}

export interface TelemetryConfig {
  enabled: boolean;
  baseUrl: string;
  authorization: string;
  /** Why tracing is off, for `collie doctor` and the Settings page. */
  reason: string | null;
}

function resolveConfig(): TelemetryConfig {
  if ((process.env.COLLIE_TELEMETRY ?? "").toLowerCase() === "off") {
    return { enabled: false, baseUrl: "", authorization: "", reason: "COLLIE_TELEMETRY=off" };
  }
  const file = process.env.COLLIE_TELEMETRY_ENV?.trim()
    || join(homedir(), ".config", "collie", "langfuse.env");
  const fromFile = parseEnvFile(file);
  const pick = (name: string): string => (process.env[name] ?? fromFile[name] ?? "").trim();
  const baseUrl = (pick("LANGFUSE_BASE_URL") || pick("LANGFUSE_HOST")).replace(/\/+$/, "");
  const publicKey = pick("LANGFUSE_PUBLIC_KEY");
  const secretKey = pick("LANGFUSE_SECRET_KEY");
  if (!baseUrl || !publicKey || !secretKey) {
    const missing = [
      ...(baseUrl ? [] : ["LANGFUSE_BASE_URL"]),
      ...(publicKey ? [] : ["LANGFUSE_PUBLIC_KEY"]),
      ...(secretKey ? [] : ["LANGFUSE_SECRET_KEY"]),
    ];
    return { enabled: false, baseUrl, authorization: "", reason: `missing ${missing.join(", ")} (env or ${file})` };
  }
  return {
    enabled: true,
    baseUrl,
    authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`,
    reason: null,
  };
}

let config = resolveConfig();
let fetchImpl: typeof fetch = fetch;

/** Test and CLI seam: point the exporter at another endpoint, or turn it off. */
export function configureTelemetry(overrides: {
  baseUrl?: string; publicKey?: string; secretKey?: string; enabled?: boolean; fetch?: typeof fetch;
}): void {
  if (overrides.fetch) fetchImpl = overrides.fetch;
  if (overrides.enabled === false) {
    config = { enabled: false, baseUrl: "", authorization: "", reason: "disabled by configureTelemetry" };
    return;
  }
  if (overrides.baseUrl && overrides.publicKey && overrides.secretKey) {
    config = {
      enabled: true,
      baseUrl: overrides.baseUrl.replace(/\/+$/, ""),
      authorization: `Basic ${Buffer.from(`${overrides.publicKey}:${overrides.secretKey}`).toString("base64")}`,
      reason: null,
    };
  }
}

export function telemetryStatus(): TelemetryConfig & { queued: number } {
  return { ...config, queued: queue.length };
}

const queue: SpanRecord[] = [];
let chain: Promise<void> = Promise.resolve();
let lastErrorAt = 0;

function noteError(error: unknown): void {
  const at = Date.now();
  if (at - lastErrorAt < ERROR_LOG_INTERVAL_MS) return;
  lastErrorAt = at;
  console.error(`collie telemetry: ${error instanceof Error ? error.message : String(error)}`);
}

function toOtlp(record: SpanRecord): Record<string, unknown> {
  const attributes = [...record.attributes].map(([key, value]) => otlpAttribute(key, value));
  return {
    traceId: record.traceId,
    spanId: record.spanId,
    ...(record.parentSpanId ? { parentSpanId: record.parentSpanId } : {}),
    name: record.name,
    kind: 1,
    startTimeUnixNano: record.startNs.toString(),
    endTimeUnixNano: (record.endNs ?? nowNs()).toString(),
    attributes,
    ...(record.events.length ? { events: record.events } : {}),
    status: { code: record.status.code, ...(record.status.message ? { message: record.status.message } : {}) },
  };
}

async function post(batch: SpanRecord[]): Promise<void> {
  const body = JSON.stringify({
    resourceSpans: [{
      resource: { attributes: [otlpAttribute("service.name", "collie")] },
      scopeSpans: [{ scope: { name: "collie.telemetry", version: "1" }, spans: batch.map(toOtlp) }],
    }],
  });
  const response = await fetchImpl(`${config.baseUrl}/api/public/otel/v1/traces`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: config.authorization },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`langfuse ${response.status}: ${(await response.text()).slice(0, 300)}`);
}

/** Sends everything queued. Batches are dropped on failure: a slow or down collector must never
 *  stall the service, and a dropped span is cheaper than a retry storm. */
export function flushTelemetry(): Promise<void> {
  if (!config.enabled) {
    queue.length = 0;
    return chain;
  }
  chain = chain.then(async () => {
    while (queue.length) {
      const batch = queue.splice(0, BATCH_MAX);
      try {
        await post(batch);
      } catch (error) {
        noteError(error);
      }
    }
  });
  return chain;
}

const timer = setInterval(() => { void flushTelemetry(); }, FLUSH_MS);
if (typeof timer.unref === "function") timer.unref();
process.on("beforeExit", () => { void flushTelemetry(); });

const storage = new AsyncLocalStorage<Span>();

export class Span {
  readonly #record: SpanRecord | null;
  #ended = false;

  constructor(record: SpanRecord | null) {
    this.#record = record;
  }

  get traceId(): string | null { return this.#record?.traceId ?? null; }
  get spanId(): string | null { return this.#record?.spanId ?? null; }

  /** W3C trace context, for handing this trace to a child process. */
  get traceparent(): string | null {
    return this.#record ? `00-${this.#record.traceId}-${this.#record.spanId}-01` : null;
  }

  set(attrs: Attrs): this {
    if (!this.#record || this.#ended) return this;
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined) continue;
      const alias = LANGFUSE_ALIASES[key];
      if (alias) this.#record.attributes.set(alias, value);
      // A key that already names a namespace (collie.*, langfuse.*, gen_ai.*) is exported as is.
      this.#record.attributes.set(key.includes(".") ? key : `collie.${key}`, value);
    }
    return this;
  }

  event(name: string, attrs: Attrs = {}): this {
    if (!this.#record || this.#ended) return this;
    const attributes = Object.entries(attrs)
      .filter(([, value]) => value !== null && value !== undefined)
      .map(([key, value]) => otlpAttribute(`collie.${key}`, value as AttrValue));
    this.#record.events.push({ name, timeUnixNano: nowNs().toString(), attributes });
    return this;
  }

  end(attrs?: Attrs): void {
    if (this.#ended) return;
    this.#ended = true;
    if (!this.#record) return;
    if (attrs) this.set(attrs);
    this.#record.endNs = nowNs();
    if (this.#record.status.code === 0) this.#record.status.code = 1;
    queue.push(this.#record);
    if (queue.length >= BATCH_MAX) void flushTelemetry();
  }

  fail(error: unknown): void {
    if (!this.#record || this.#ended) return;
    const message = error instanceof Error ? error.message : String(error);
    this.#record.status = { code: 2, message: truncate(message) };
    this.#record.attributes.set("collie.error", truncate(message));
    this.end();
  }
}

/** A span with no collector behind it: every method is inert, so callers need no branches. */
const NOOP = new Span(null);

export function currentSpan(): Span | null {
  return storage.getStore() ?? null;
}

export function startSpan(name: string, attrs: Attrs = {}, options: SpanOptions = {}): Span {
  if (!config.enabled) return NOOP;
  const parent = options.root ? null : (options.parent ?? storage.getStore() ?? null);
  const record: SpanRecord = {
    traceId: parent?.traceId ?? randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex"),
    parentSpanId: parent ? (parent.traceparent?.split("-")[2] ?? null) : null,
    name,
    type: options.type ?? "span",
    startNs: nowNs(),
    endNs: null,
    attributes: new Map([["langfuse.observation.type", options.type ?? "span"]]),
    events: [],
    status: { code: 0 },
  };
  const span = new Span(record);
  span.set(attrs);
  return span;
}

/** Runs `body` inside a span; nested `withSpan` calls become its children. */
export async function withSpan<T>(
  name: string,
  attrs: Attrs,
  body: (span: Span) => Promise<T> | T,
  options: SpanOptions = {},
): Promise<T> {
  if (!config.enabled) return await body(NOOP);
  const span = startSpan(name, attrs, options);
  try {
    const result = await storage.run(span, () => body(span));
    span.end();
    return result;
  } catch (error) {
    span.fail(error);
    throw error;
  }
}
