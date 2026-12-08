import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadProtocol } from "../../protocol/validate.mjs";
import type { CoordinatorResult } from "../../kernel/coordinator.ts";

type Json = Record<string, any>;
const protocol = await loadProtocol(resolve(new URL("../../protocol", import.meta.url).pathname));

export interface CoordinatorConfig {
  cli: "claude" | "codex";
  model?: string;
  effort?: string;
}

export interface CoordinatorRunnerInput {
  command: string;
  args: string[];
  input: string;
  timeoutMs?: number;
  cwd?: string;
}
export type CoordinatorRunner = (input: CoordinatorRunnerInput) => Promise<string>;

export function coordinatorConfig(settings: Json, space: string): CoordinatorConfig {
  const everywhere = settings.everywhere?.coordinator ?? {};
  const local = settings.spaces?.[space]?.coordinator ?? {};
  const config = { ...everywhere, ...local };
  if (!["claude", "codex"].includes(config.cli)) {
    throw new Error(`space ${space} needs coordinator.cli = claude or codex`);
  }
  return config as CoordinatorConfig;
}

export function coordinatorCliArgs(config: CoordinatorConfig): string[] {
  const model = config.model && config.model !== "default" ? config.model : null;
  if (config.cli === "codex") {
    return [
      "exec", "--json", "-",
      ...(model ? ["--model", model] : []),
      ...(config.effort ? ["-c", `model_reasoning_effort=${JSON.stringify(config.effort)}`] : []),
      ...(config.fast !== undefined ? ["-c", `service_tier=${JSON.stringify(config.fast ? "fast" : "default")}`] : []),
      ...(config.perm === "full" ? ["--dangerously-bypass-approvals-and-sandbox"]
        : config.perm === "read-only" ? ["-s", "read-only", "-a", "on-request"]
        : config.perm ? ["-s", "workspace-write", "-a", "on-request"] : []),
    ];
  }
  return [
    "-p", "--output-format", "json",
    ...(model ? ["--model", model] : []),
    ...(config.effort ? ["--effort", config.effort] : []),
    ...(config.fast !== undefined ? ["--settings", JSON.stringify({ fastMode: Boolean(config.fast) })] : []),
    ...(config.perm === "bypassPermissions" ? ["--dangerously-skip-permissions"]
      : config.perm ? ["--permission-mode", config.perm === "manual" ? "default" : config.perm] : []),
  ];
}

function hasCompletedResult(output: string): boolean {
  const events = output.trim().split("\n").flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  if (!events.some((event) => event.type === "item.completed" && event.item?.type === "agent_message")) return false;
  try { parseOutput(output); return true; } catch { return false; }
}

export const defaultRunner: CoordinatorRunner = ({ command, args, input, timeoutMs = 120_000, cwd }) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], ...(cwd ? { cwd } : {}) });
  let stdout = "", stderr = "", finished = false;
  const finish = () => {
    if (finished) return false;
    finished = true;
    clearTimeout(timer);
    return true;
  };
  const timer = setTimeout(() => {
    if (!finish()) return;
    child.kill();
    const diagnostic = (stderr.trim() || stdout.trim()).slice(-500);
    const error = new Error(`coordinator timed out after ${timeoutMs}ms${diagnostic ? `: ${diagnostic}` : ""}`);
    console.error(error.message);
    reject(error);
  }, timeoutMs);
  timer.unref();
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (hasCompletedResult(stdout) && finish()) {
      child.kill();
      resolve(stdout);
    }
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", (error) => { if (finish()) reject(error); });
  child.on("close", (code) => {
    if (!finish()) return;
    if (code === 0) resolve(stdout);
    else reject(new Error(`coordinator exited ${code}: ${stderr.slice(0, 500)}`));
  });
  child.stdin.end(input);
});

function resultText(output: unknown): string {
  if (typeof output === "string") return output;
  if (output && typeof output === "object") {
    const value = output as Json;
    for (const key of ["result", "text", "message", "content"]) {
      if (typeof value[key] === "string") return value[key];
    }
    for (const nested of [value.item, value.message, value.payload]) {
      if (nested && typeof nested === "object" && typeof nested.text === "string") return nested.text;
    }
  }
  throw new Error("coordinator output has no CoordinatorResult text");
}

/** Token / cost accounting a CLI reports next to its answer; absent when the CLI emits none. */
function usageOf(value: unknown): Json | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Json;
  for (const key of ["usage", "token_usage", "total_usage"]) {
    const usage = record[key];
    if (!usage || typeof usage !== "object") continue;
    return {
      ...usage,
      ...(typeof record.total_cost_usd === "number" ? { total_cost_usd: record.total_cost_usd } : {}),
      ...(typeof record.num_turns === "number" ? { num_turns: record.num_turns } : {}),
    };
  }
  return null;
}

function parseOutput(stdout: string): { result: unknown; session: string | null; usage: Json | null } {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("coordinator returned no output");
  try {
    const direct = JSON.parse(trimmed);
    const session = direct?.session_id ?? direct?.session ?? direct?.thread_id ?? null;
    if (direct && typeof direct === "object" && ("decision" in direct || "request" in direct)) {
      const result = { ...direct };
      delete result.session_id;
      delete result.session;
      delete result.thread_id;
      return { result, session, usage: usageOf(direct) };
    }
    return { result: JSON.parse(resultText(direct)), session, usage: usageOf(direct) };
  } catch { /* JSONL or fenced output below. */ }

  const events = trimmed.split("\n").flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const session = events.map((event) => event.session_id ?? event.session ?? event.thread_id).find(Boolean) ?? null;
  const texts = events.flatMap((event) => { try { return [resultText(event)]; } catch { return []; } });
  const candidate = texts.at(-1) ?? trimmed;
  const fenced = candidate.match(/```(?:json)?\s*([\s\S]*?)```/);
  return {
    result: JSON.parse(fenced?.[1] ?? candidate),
    session,
    usage: events.map(usageOf).findLast(Boolean) ?? null,
  };
}

export function validateCoordinatorResult(
  value: unknown,
  options: { space: string; at: string },
): CoordinatorResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("CoordinatorResult must be a JSON object");
  const result = value as Json;
  if (result.decision === null && result.request === null && result.message === null) {
    throw new Error("CoordinatorResult requires at least one non-null output");
  }
  const candidate = {
    ...result,
    decision: result.decision === null ? null : {
      id: "dc_00000000", key: "coordinator:validate", space: options.space,
      origin: "event", event_ref: null, case_ref: null,
      decided_by: "coordinator", decided_at: options.at,
      occurrence: { object_key: "none:coordinator", kind: "none", round: 1, hops: 0 },
      risk: { tags: [], requires_approval: false },
      run: { kind: "build", task_ref: null },
      ...result.decision,
    },
    request: result.request === null ? null : {
      request_id: "req_validation", space: options.space, case_ref: null,
      context_ref: null, task_ref: null, receipt_ref: null, action_ref: null, supersedes_ref: null,
      created_at: options.at, created_by: "coordinator",
      ...result.request,
    },
  };
  const validation = protocol.validate(candidate, "urn:collie:coordinator-result:v1");
  if (!validation.valid) {
    throw new Error(`CoordinatorResult is invalid: ${validation.errors.map((error: Json) => `${error.path || "/"} ${error.message}`).join("; ")}`);
  }
  return { decision: result.decision, request: result.request, message: result.message };
}

/** One-shot Coordinator runs still serialize decisions within each space. */
const queues = new Map<string, Promise<unknown>>();
export function enqueueCoordinatorJob<T>(space: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(space) ?? Promise.resolve();
  const next = previous.then(task, task);
  queues.set(space, next.catch(() => {}));
  return next;
}

export async function runCoordinator(
  job: Json,
  config: CoordinatorConfig,
  options: { run?: CoordinatorRunner; now?: () => Date; timeoutMs?: number; cwd?: string } = {},
): Promise<{ result: CoordinatorResult; session: string | null; metrics: Json }> {
  const prompt = `${await readFile(job.instruction.role_prompt_ref, "utf8")}\n\n只输出一个符合 ${job.instruction.output_contract} 的 CoordinatorResult JSON。\n${JSON.stringify(job)}`;
  const startedAt = Date.now();
  const output = await (options.run ?? defaultRunner)({
    command: config.cli,
    args: coordinatorCliArgs(config),
    input: prompt,
    timeoutMs: options.timeoutMs ?? 120_000,
    cwd: options.cwd,
  });
  const parsed = parseOutput(output);
  const at = (options.now ?? (() => new Date()))().toISOString();
  const usage = parsed.usage ?? {};
  return {
    result: validateCoordinatorResult(parsed.result, { space: job.space.primary, at }),
    session: parsed.session,
    // What one Coordinator round cost, for the trace; a CLI that reports no usage simply has none.
    metrics: {
      prompt_bytes: Buffer.byteLength(prompt),
      output_bytes: Buffer.byteLength(output),
      cli_duration_ms: Date.now() - startedAt,
      ...(typeof usage.input_tokens === "number" ? { input_tokens: usage.input_tokens } : {}),
      ...(typeof usage.output_tokens === "number" ? { output_tokens: usage.output_tokens } : {}),
      ...(typeof usage.total_cost_usd === "number" ? { cost_usd: usage.total_cost_usd } : {}),
      ...(typeof usage.num_turns === "number" ? { num_turns: usage.num_turns } : {}),
    },
  };
}
