import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadProtocol } from "../../protocol/validate.mjs";
import type { AssistantResult } from "../../kernel/assistant.ts";
import { effortChoices } from "../../core/agents.js";
import { skillBlock } from "./skill.ts";
import { ensureOmpAllow, ompConfigPath } from "../../kernel/omp-allow.ts";

type Json = Record<string, any>;
const protocol = await loadProtocol(resolve(new URL("../../protocol", import.meta.url).pathname));

export interface AssistantConfig {
  cli: "claude" | "codex" | "omp" | "pi";
  model?: string;
  effort?: string;
  fast?: boolean;
  perm?: string;
}

export interface AssistantRunnerInput {
  command: string;
  args: string[];
  input: string;
  timeoutMs?: number;
  cwd?: string;
}
export type AssistantRunner = (input: AssistantRunnerInput) => Promise<string>;

export function assistantConfig(settings: Json, space: string): AssistantConfig {
  const everywhere = settings.everywhere?.assistant ?? {};
  const local = settings.spaces?.[space]?.assistant ?? {};
  const config = { ...everywhere, ...local };
  if (!["claude", "codex", "omp", "pi"].includes(config.cli)) {
    throw new Error(`space ${space} needs assistant.cli = claude, codex, omp or pi`);
  }
  return config as AssistantConfig;
}

export function assistantCliArgs(config: AssistantConfig, ompConfig?: string | null): string[] {
  const model = config.model && config.model !== "default" ? config.model : null;
  const effort = config.effort && effortChoices(config.cli).includes(config.effort) ? config.effort : null;
  if (config.cli === "codex") {
    return [
      "exec", "--json", "-",
      ...(model ? ["--model", model] : []),
      ...(effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
      ...(config.fast !== undefined ? ["-c", `service_tier=${JSON.stringify(config.fast ? "fast" : "default")}`] : []),
      ...(config.perm === "full" ? ["--dangerously-bypass-approvals-and-sandbox"]
        : config.perm === "read-only" ? ["-s", "read-only", "-a", "on-request"]
        : config.perm ? ["-s", "workspace-write", "-a", "on-request"] : []),
    ];
  }
  if (config.cli === "omp") {
    return [
      // Bash (for `collie`), read only; no MCP servers, LSP, extensions or memory. JSON output
      // is the CLI's own message events, so the result is parsed the same way as Codex's.
      "-p", "--no-session", "--no-tools", "--tools=read,bash", "--no-skills", "--no-rules", "--mode=json",
      ...(model ? [`--model=${model}`] : []),
      ...(effort ? [`--thinking=${effort}`] : []),
      ...(config.fast !== undefined ? [`--service-tier=${config.fast ? "priority" : "default"}`] : []),
      ...(config.perm === "full" ? ["--auto-approve"]
        : config.perm === "auto" ? ["--approval-mode=write"]
        : config.perm ? ["--approval-mode=always-ask"] : []),
      ...(ompConfig ? [`--config=${ompConfig}`] : []),
    ];
  }
  if (config.cli === "pi") {
    return [
      "-p", "--no-session", "--no-skills", "--no-context-files", "--no-mcp", "--tools", "read,bash", "--mode", "json",
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--thinking", effort] : []),
    ];
  }
  return [
    "-p", "--output-format", "json",
    // A judgment needs none of the operator's MCP servers: they add their tool descriptions to
    // every request (measured: 59.5k vs 38.1k input tokens) and cost seconds of startup before
    // the first call. The Assistant reads facts through `collie`, not through those servers.
    "--strict-mcp-config",
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []),
    ...(config.fast !== undefined ? ["--settings", JSON.stringify({ fastMode: Boolean(config.fast) })] : []),
    ...(config.perm === "bypassPermissions" ? ["--dangerously-skip-permissions"]
      : config.perm ? ["--permission-mode", config.perm === "manual" ? "default" : config.perm] : []),
  ];
}

function hasCompletedResult(output: string): boolean {
  const events = output.trim().split("\n").flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const complete = events.some((event) =>
    (event.type === "item.completed" && event.item?.type === "agent_message")
    || event.type === "result"
    || (event.type === "message_end" && event.message?.role === "assistant"));
  if (!complete) return false;
  try { parseOutput(output); return true; } catch { return false; }
}

export const defaultRunner: AssistantRunner = ({ command, args, input, timeoutMs = 120_000, cwd }) => new Promise((resolve, reject) => {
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
    child.kill("SIGKILL");
    const diagnostic = (stderr.trim() || stdout.trim()).slice(-500);
    const error = new Error(`assistant timed out after ${timeoutMs}ms${diagnostic ? `: ${diagnostic}` : ""}`);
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
    else reject(new Error(`assistant exited ${code}: ${stderr.slice(0, 500)}`));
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
    // omp/pi's message shape: { type: "message" | "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }
    if ((value.type === "message" || value.type === "message_end") && value.message?.role === "assistant" && Array.isArray(value.message.content)) {
      const text = value.message.content
        .filter((part: Json) => part && typeof part === "object" && ["text", "output_text"].includes(part.type))
        .map((part: Json) => part.text)
        .filter(Boolean).join("\n").trim();
      if (text) return text;
    }
  }
  throw new Error("assistant output has no AssistantResult text");
}

function parseOutput(stdout: string): { result: unknown; session: string | null } {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("assistant returned no output");
  try {
    const direct = JSON.parse(trimmed);
    const session = direct?.session_id ?? direct?.session ?? direct?.thread_id ?? null;
    if (direct && typeof direct === "object" && ("decision" in direct || "request" in direct || "dismissed" in direct)) {
      const result = { ...direct };
      delete result.session_id;
      delete result.session;
      delete result.thread_id;
      return { result, session };
    }
    return { result: JSON.parse(resultText(direct)), session };
  } catch { /* JSONL or fenced output below. */ }

  const events = trimmed.split("\n").flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const session = events.map((event) => event.session_id ?? event.session ?? event.thread_id).find(Boolean) ?? null;
  const texts = events.flatMap((event) => { try { return [resultText(event)]; } catch { return []; } });
  const candidate = texts.at(-1) ?? trimmed;
  const fenced = candidate.match(/```(?:json)?\s*([\s\S]*?)```/);
  return { result: JSON.parse(fenced?.[1] ?? candidate), session };
}

export function validateAssistantResult(
  value: unknown,
  options: { space: string; at: string },
): AssistantResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("AssistantResult must be a JSON object");
  const result = value as Json;
  // The envelope's spelling is normalized, not its content: a missing nullable key means null,
  // and `why` is a one-line summary the schema caps at 140 characters — the service truncates its
  // own `why` texts the same way.
  const decision = result.decision ?? null;
  const request = result.request ?? null;
  const message = result.message ?? null;
  // Two spellings a assistant reaches for that the envelope does not have: a dismissal written
  // inside the Decision is the envelope's own field, and `created_at` belongs to a Request. Both
  // are moved or dropped here, so the shape the schema refuses is not a shape that fails a judgment.
  const envelope: Json = { ...result };
  delete envelope.created_at;
  const decisionBody: Json | null = decision !== null && typeof decision === "object" && !Array.isArray(decision) ? { ...decision } : null;
  if (decisionBody) {
    if (envelope.dismissed === undefined && decisionBody.dismissed !== undefined) envelope.dismissed = decisionBody.dismissed;
    delete decisionBody.dismissed;
    if (typeof decisionBody.why === "string" && decisionBody.why.length > 140) decisionBody.why = decisionBody.why.slice(0, 140);
  }
  if (decision === null && request === null && message === null && !result.dismissed) {
    throw new Error("AssistantResult requires at least one non-null output");
  }
  const candidate = {
    ...envelope,
    decision: decisionBody === null ? null : {
      id: "dc_00000000", key: "assistant:validate", space: options.space,
      origin: "event", input_ref: null,
      decided_by: "assistant", decided_at: options.at,
      occurrence: { object_key: "none:assistant", kind: "none", round: 1, hops: 0 },
      risk: { tags: [], requires_approval: false },
      run: { kind: "build", task_ref: null },
      ...decisionBody,
    },
    request: request === null ? null : {
      request_id: "req_validation", space: options.space, origin: "event", input_ref: null,
      context_ref: null, task_ref: null, receipt_ref: null, action_ref: null, supersedes_ref: null,
      created_at: options.at, created_by: "assistant",
      ...request,
    },
    message,
  };
  const validation = protocol.validate(candidate, "urn:collie:assistant-result:v1");
  if (!validation.valid) {
    throw new Error(`AssistantResult is invalid: ${validation.errors.map((error: Json) => `${error.path || "/"} ${error.message}`).join("; ")}`);
  }
  return {
    decision: decisionBody,
    request,
    message,
    ...(envelope.dismissed === undefined ? {} : { dismissed: envelope.dismissed ?? null }),
  };
}

/** One-shot Assistant runs still serialize decisions within each space. */
const queues = new Map<string, Promise<unknown>>();
export function enqueueAssistantJob<T>(space: string, task: () => Promise<T>, timeoutMs?: number): Promise<T> {
  const previous = queues.get(space) ?? Promise.resolve();
  const run = async (): Promise<T> => {
    if (!timeoutMs) return await task();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`assistant job timed out after ${timeoutMs}ms`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const next = previous.then(run, run);
  queues.set(space, next.catch(() => {}));
  return next;
}

export async function runAssistant(
  job: Json,
  config: AssistantConfig,
  options: { run?: AssistantRunner; now?: () => Date; timeoutMs?: number; cwd?: string } = {},
): Promise<{ result: AssistantResult; session: string | null }> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const prompt = `${await readFile(job.instruction.role_prompt_ref, "utf8")}\n\n${skillBlock(job.instruction.cli_skill_ref)}只输出一个符合 ${job.instruction.output_contract} 的 AssistantResult JSON。\n${JSON.stringify(job)}\n\n输出必须包含 decision、request、message 三个键，用不到的写 null；decision.why 不超过 140 个字符。`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let output: string;
  const ompConfig = config.cli === "omp" ? ensureOmpAllow(ompConfigPath(process.env)) : null;
  try {
    output = await Promise.race([
      (options.run ?? defaultRunner)({
        command: config.cli,
        args: assistantCliArgs(config, ompConfig),
        input: prompt,
        timeoutMs,
        cwd: options.cwd,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`assistant timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const parsed = parseOutput(output);
  const at = (options.now ?? (() => new Date()))().toISOString();
  return {
    result: validateAssistantResult(parsed.result, { space: job.space.primary, at }),
    session: parsed.session,
  };
}
