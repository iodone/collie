// A task's own options and the argv its agent runs on. Pure: settings, folder and task are passed in.
//
// This is the task layer's rule for how a role's settings become a command line. The window has
// its own copy of the argv rules in core/agents.js (with resume and kept flags on top); the two
// should not drift.

import { bare, settingsFor, settingsLayers } from "./settings.ts";
import { effortChoices } from "../core/agents.js";

export type Json = Record<string, any>;

export const AGENTS: Record<string, string[]> = {
  claude: ["claude"], codex: ["codex", "--no-daemon"], omp: ["omp"], pi: ["pi"],
};
/** What an agent CLI is called in words. */
export const AGENT_NAMES: Record<string, string> = {
  claude: "Claude Code", codex: "Codex", omp: "oh-my-pi", pi: "Pi",
};

const SET_KEYS: Record<string, string> = {
  agent: "agent", "task.agent": "agent", model: "model", "task.model": "model",
  effort: "effort", "task.effort": "effort", fast: "fast", "task.fast": "fast",
  perm: "perm", "task.perm": "perm", playbook: "playbook",
};
export const PROOF_WORDS = "show verifiable proof in one recipe artifact: each proof with a one-line caption, real and from this work now, "
  + "plus a \"Not proven\" list; then say ready with --proof <its id>";

// An argv is only an argv when it has words, and a mapping only counts when it has keys.
const hasArgv = (pick: Json): boolean => Array.isArray(pick.argv) && pick.argv.length > 0;
const nonEmpty = (value: unknown): Json | undefined =>
  (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0 ? value as Json : undefined);

/** How to start an agent from a role's settings {agent, model, effort, fast, perm}, or its own argv. */
export function argvFor(pick: Json | null | undefined): string[] | null {
  if (!pick) return null;
  if (hasArgv(pick)) return pick.argv.map((item: unknown) => String(item));
  const agent = pick.agent;
  const effort = pick.effort && effortChoices(agent).includes(String(pick.effort)) ? pick.effort : null;
  if (agent === "claude") {
    const argv = ["claude"];
    if (pick.model) argv.push("--model", pick.model);
    if (effort) argv.push("--effort", effort);
    argv.push("--settings", `{"fastMode": ${pick.fast ? "true" : "false"}}`);
    const perm = pick.perm;
    if (perm === "bypassPermissions") argv.push("--dangerously-skip-permissions");
    else if (perm) argv.push("--permission-mode", perm === "manual" ? "default" : perm);
    return argv;
  }
  if (agent === "codex") {
    const argv = ["codex", "--no-daemon"];
    if (pick.model) argv.push("-m", pick.model);
    if (effort) argv.push("-c", `model_reasoning_effort="${effort}"`);
    // Always said, so Fast off wins over a service_tier in config.toml.
    argv.push("-c", `service_tier="${pick.fast ? "fast" : "default"}"`);
    const perm = pick.perm;
    if (perm === "full") argv.push("--dangerously-bypass-approvals-and-sandbox");
    else if (perm === "read-only") argv.push("-s", "read-only", "-a", "on-request");
    else if (perm) argv.push("-s", "workspace-write", "-a", "on-request");
    return argv;
  }
  if (agent === "omp") {
    const argv = ["omp"];
    if (pick.model) argv.push(`--model=${pick.model}`);
    if (effort) argv.push(`--thinking=${effort}`);
    // Always said when a choice is given, so Fast off wins over omp's own settings.
    if (pick.fast !== undefined) argv.push(`--service-tier=${pick.fast ? "priority" : "default"}`);
    const perm = pick.perm;
    if (perm === "full") argv.push("--auto-approve");
    else if (perm === "auto") argv.push("--approval-mode=write");
    else if (perm) argv.push("--approval-mode=always-ask");
    return argv;
  }
  if (agent === "pi") {
    const argv = ["pi"];
    if (pick.model) argv.push("--model", pick.model);
    if (effort) argv.push("--thinking", effort);
    // pi has no permission mode and no fast service tier.
    return argv;
  }
  return agent ? [agent] : null;
}

export const agentKey = (argv: string[]): string => argv[0].split("/").at(-1)!;

/** A CLI's own argv; Codex runs its commands outside hc, so it always gets --no-daemon. */
export function agentArgv(key: string): string[] {
  const argv = [...(AGENTS[key] ?? [key])];
  if (agentKey(argv) === "codex" && !argv.includes("--no-daemon")) argv.push("--no-daemon");
  return argv;
}

/** (model, effort) an agent's argv asks for, as argvFor writes them; null where it does not. */
export function argvModel(argv: string[]): { model: string | null; effort: string | null } {
  let model: string | null = null;
  let effort: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    const val = next !== undefined && !next.startsWith("-") ? next : undefined;
    if ((flag === "--model" || flag === "-m") && val !== undefined) model = val;
    else if (flag.startsWith("--model=")) model = flag.slice("--model=".length);
    else if (flag === "--effort" && val !== undefined) effort = val;
    else if (flag === "--thinking" && val !== undefined) effort = val;
    else if (flag.startsWith("--thinking=")) effort = flag.slice("--thinking=".length);
    else if ((flag === "-c" || flag === "--config") && next?.startsWith("model_reasoning_effort=")) {
      effort = next.split("=").slice(1).join("=").replace(/^["']/, "").replace(/["']$/, "");
    }
  }
  return { model, effort };
}

type Layered = { settings: Json; folder: string; space?: string };

/**
 * What a task's agent runs on, {agent, model, effort, fast, perm}: Settings' worker, then the
 * task's own options, then `agent` (start --agent). Another CLI than Settings' starts from its own
 * defaults, because models and permissions differ per CLI.
 */
export function workerPick(input: Layered & { task: Json; agent?: string }): Json {
  const cfg = settingsFor(settingsLayers(input));
  let pick: Json = { ...(nonEmpty(cfg.driver) ?? nonEmpty(cfg.worker) ?? {}) };
  for (const key of [input.task.agent, input.agent]) {
    if (key && key !== pick.agent) pick = { agent: key };
  }
  if (!pick.agent && !hasArgv(pick)) pick.agent = "claude";
  for (const key of ["model", "effort", "fast", "perm"]) {
    if (input.task[key] !== null && input.task[key] !== undefined) pick[key] = input.task[key];
  }
  return pick;
}

/** An argv given on the command line (--argv). */
export function agentArgvFrom(json: string): string[] {
  let given: unknown;
  try { given = JSON.parse(json); } catch { throw new Error("--argv must be a JSON list"); }
  if (!Array.isArray(given) || given.length === 0) throw new Error("--argv must be a JSON list");
  const argv = given.map(String);
  // Codex runs its commands outside hc without --no-daemon.
  if (agentKey(argv) === "codex" && !argv.includes("--no-daemon")) argv.push("--no-daemon");
  return argv;
}

/** A task's agent when nobody gave an argv. */
export function workerArgv(input: Layered & { task: Json; agent?: string }): string[] {
  const pick = workerPick(input);
  if (hasArgv(pick) && !(input.task.model || input.task.effort)) return argvFor(pick)!;
  delete pick.argv;
  pick.agent ??= "claude";
  return argvFor(pick) ?? agentArgv(pick.agent);
}

/** Sets one driver / playbook option on a task; "default" or an empty value hands it back to Settings. */
export function setTask(task: Json, key: string, value: string): void {
  const field = SET_KEYS[key.trim().toLowerCase()];
  if (!field) throw new Error(`--set takes agent, model, effort, fast, perm or playbook, not ${JSON.stringify(key)}.`);
  const text = value.trim().replace(/^["']+/, "").replace(/["']+$/, "").trim();
  if (!text || text.toLowerCase() === "default") {
    delete task[field];
    return;
  }
  if (field === "effort") {
    const allowed = effortChoices(task.agent);
    if (!allowed.includes(text.toLowerCase())) throw new Error(`effort is one of ${allowed.join(", ")} (or default).`);
  }
  if (field === "fast") {
    if (!["true", "false"].includes(text.toLowerCase())) throw new Error("fast is true or false (or default).");
    task[field] = text.toLowerCase() === "true";
    return;
  }
  task[field] = text;
}

/** Applies add / edit's driver flags, then any --set pairs. */
export function setOpts(task: Json, flags: { agent?: string; model?: string; effort?: string; fast?: string; perm?: string; set?: string[] }): void {
  const touched = new Set<string>();
  for (const flag of ["agent", "model", "effort", "fast", "perm"] as const) {
    const value = flags[flag];
    if (value !== null && value !== undefined) { setTask(task, flag, value); touched.add(flag); }
  }
  for (const pair of flags.set ?? []) {
    if (!pair.includes("=")) throw new Error(`--set takes key=value, not ${JSON.stringify(pair)}.`);
    const index = pair.indexOf("=");
    const key = pair.slice(0, index);
    setTask(task, key, pair.slice(index + 1));
    const field = SET_KEYS[key.trim().toLowerCase()];
    if (field) touched.add(field);
  }
  if ((touched.has("agent") || touched.has("effort")) && task.agent && task.effort) {
    const allowed = effortChoices(task.agent);
    if (!allowed.includes(task.effort)) {
      // Switching the CLI clears an effort inherited from the old CLI, as Settings does; an
      // effort named in this command that the chosen CLI cannot run is still refused.
      if (touched.has("effort")) throw new Error(`effort is one of ${allowed.join(", ")} for ${task.agent} (or default).`);
      delete task.effort;
    }
  }
}

/** Who set a setting that differs from the default: "folder", "machine", "all", or null. */
export function byLayer(input: Layered & { section: string; key: string | null; value: unknown; default: unknown }): string | null {
  if (input.value === input.default) return null;
  const [everywhere, machine, mine] = settingsLayers(input);
  for (const [by, layer] of [["folder", mine], ["machine", machine], ["all", everywhere]] as [string, Json][]) {
    const section = nonEmpty(layer[input.section]);
    if (!section) continue;
    if (!input.key) return by;
    // Python's `key in value` is a substring test when the section is not a mapping.
    if (typeof section === "string" ? section.includes(input.key) : input.key in section) return by;
  }
  return null;
}

/** Driver, branch and proof settings shown in the brief; no review or delivery policy. */
export function taskSettings(input: Layered & { task: Json; argv?: string[] }): Json[] {
  const { task } = input;
  const space = input.space || task.space;
  const layered = { ...input, space };
  const cfg = settingsFor(settingsLayers(layered));
  const fromAgents = task.agents?.length ? task.agents.at(-1).argv : undefined;
  const argv = [input.argv, fromAgents, undefined].find((candidate) => Array.isArray(candidate) && candidate.length > 0)
    ?? workerArgv(layered);
  const agent = agentKey(argv);
  const { model, effort } = argvModel(argv);
  const driverBy = ["agent", "model", "effort"].some((field) => task[field])
    ? "task"
    : byLayer({
      ...layered, section: nonEmpty(cfg.driver) ? "driver" : "worker", key: null,
      value: Boolean(nonEmpty(cfg.driver) ?? nonEmpty(cfg.worker)), default: false,
    });
  const lines: Json[] = [{
    label: "Agent",
    text: agent + (model ? `, model ${model}` : "") + (effort ? `, effort ${effort}` : ""),
    value: { agent, model, effort },
    by: driverBy,
  }];
  if (task.base_set) {
    lines.push({ label: "Base", text: `${task.base}: your branch starts from it`, value: task.base, by: task.base_by === "space" ? "folder" : "task" });
  }
  lines.push({ label: "Proof", text: PROOF_WORDS, value: true, by: null });
  return lines;
}

export { bare };
