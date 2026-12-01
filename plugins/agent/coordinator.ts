import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadProtocol } from "../../protocol/validate.mjs";
import { settle } from "../../protocol/invariants.mjs";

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
    ];
  }
  return [
    "-p", "--output-format", "json",
    ...(model ? ["--model", model] : []),
    ...(config.effort ? ["--effort", config.effort] : []),
  ];
}

const defaultRunner: CoordinatorRunner = ({ command, args, input, timeoutMs = 120_000 }) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  const timer = setTimeout(() => { child.kill(); reject(new Error(`coordinator timed out after ${timeoutMs}ms`)); }, timeoutMs);
  timer.unref();
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", (error) => { clearTimeout(timer); reject(error); });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (code === 0) resolve(stdout);
    else reject(new Error(`coordinator exited ${code}: ${stderr.slice(0, 500)}`));
  });
  child.stdin.end(input);
});

function decisionText(output: unknown): string {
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
  throw new Error("coordinator output has no Decision text");
}

function parseOutput(stdout: string): { decision: Json; session: string | null } {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("coordinator returned no output");
  try {
    const direct = JSON.parse(trimmed);
    if (direct.actions) return { decision: direct, session: direct.session_id ?? direct.session ?? null };
    return { decision: JSON.parse(decisionText(direct)), session: direct.session_id ?? direct.session ?? null };
  } catch { /* JSONL or fenced output below. */ }

  const events = trimmed.split("\n").flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const session = events.map((event) => event.session_id ?? event.session ?? event.thread_id).find(Boolean) ?? null;
  const texts = events.flatMap((event) => { try { return [decisionText(event)]; } catch { return []; } });
  const candidate = texts.at(-1) ?? trimmed;
  const fenced = candidate.match(/```(?:json)?\s*([\s\S]*?)```/);
  return { decision: JSON.parse(fenced?.[1] ?? candidate), session };
}

export function validateProposal(value: unknown, options: { space: string; at: string }): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Coordinator Decision must be a JSON object");
  const proposal = value as Json;
  if (!["open", "waiting", "settled"].includes(proposal.state)) throw new Error("Coordinator Decision needs state = open | waiting | settled");
  if (typeof proposal.why !== "string" || !proposal.why.trim() || proposal.why.length > 140) {
    throw new Error("Coordinator Decision needs why ≤ 140 chars");
  }
  if (!Array.isArray(proposal.actions)) throw new Error("Coordinator Decision needs an actions array");

  const run: Json = { task_ref: null, coordinator_ref: null };
  if (proposal.run && typeof proposal.run === "object" && proposal.run.kind) run.kind = proposal.run.kind;
  const playbook = proposal.playbook ?? null;
  const waiting = proposal.state === "waiting";
  const priorityAction = proposal.actions.find((action: Json) => action.kind === "priority");
  const holdAction = proposal.actions.find((action: Json) => action.kind === "hold");
  const policyAction = proposal.actions.find((action: Json) => action.kind === "propose_policy");
  const priority = priorityAction?.priority ? { value: priorityAction.priority.value, set_at: options.at } : null;
  const hold = holdAction?.hold ? { until: holdAction.hold.until ?? null, reason: holdAction.hold.reason } : null;
  const policy = policyAction?.rule ? { ...policyAction.rule } : null;
  const candidate = {
    id: "dc_00000000", key: "coordinator:validate", space: options.space,
    space_candidates: [options.space], event_ref: null, case_ref: null,
    state: proposal.state, why: proposal.why, decided_by: "coordinator", decided_at: options.at,
    decision_ref: proposal.decision_ref ?? null,
    playbook,
    occurrence: { object_key: "none:coordinator", kind: "none", round: 1, hops: 0 },
    actions: proposal.actions,
    risk: { tags: [], forced_waiting: false },
    run,
    human_boundary: { form: waiting ? "card" : "none", chat_injection: false },
    priority,
    hold,
    card: waiting ? proposal.card ?? null : null,
    receipt_ref: null,
    proposal: policy,
    ack: null,
    settled: null,
  };
  if (proposal.state === "settled") {
    Object.assign(candidate, settle(candidate, {
      at: options.at, by: "coordinator", outcome: proposal.settled?.outcome ?? "dropped",
    }));
  }
  const result = protocol.validate(candidate, "urn:collie:decision:v1");
  if (!result.valid) {
    throw new Error(`Coordinator Decision is invalid: ${result.errors.map((error: Json) => `${error.path || "/"} ${error.message}`).join("; ")}`);
  }
  return {
    ...(proposal.decision_ref ? { decision_ref: proposal.decision_ref } : {}),
    state: proposal.state,
    why: proposal.why,
    actions: proposal.actions,
    ...(playbook ? { playbook } : {}),
    ...(run.kind ? { run: { kind: run.kind } } : {}),
    ...(priority ? { priority } : {}),
    ...(hold ? { hold } : {}),
    ...(waiting ? { card: proposal.card } : {}),
    ...(policy ? { proposal: policy } : {}),
    ...(candidate.settled ? { settled: candidate.settled } : {}),
  };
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
  options: { run?: CoordinatorRunner; now?: () => Date; timeoutMs?: number } = {},
): Promise<{ decision: Json; session: string | null }> {
  const prompt = `${await readFile(job.instruction.role_prompt_ref, "utf8")}\n\n只输出一个符合 ${job.instruction.output_contract} 的 Decision JSON。\n${JSON.stringify(job)}`;
  const output = await (options.run ?? defaultRunner)({
    command: config.cli,
    args: coordinatorCliArgs(config),
    input: prompt,
    timeoutMs: options.timeoutMs ?? 120_000,
  });
  const parsed = parseOutput(output);
  const at = (options.now ?? (() => new Date()))().toISOString();
  return { decision: validateProposal(parsed.decision, { space: job.space.primary, at }), session: parsed.session };
}
