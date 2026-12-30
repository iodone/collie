// A task's live terminals, as herdr reports them: its agents, its helpers, and what "running" means.
// IO only: the judgement about a task's status stays in kernel/.

import { spawnSync } from "node:child_process";
import { statusState } from "../../core/terminal-status.js";
import { runtimeJson, type RuntimeRunner } from "../runtime/runner.ts";
import { LABELS } from "../../kernel/labels.ts";

export type Json = Record<string, any>;

// A worker's own helper agents: hc children it starts itself, labelled with its task and a helper role.
const HELPER_ROLES = ["reviewer", "verifier", "helper"];
/** The shells a terminal's foreground can be: an agent is anything else. */
export const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "xonsh", "pwsh", "powershell", "elvish"]);

/** Its parent's address as hc ls writes this terminal's: another machine's names its parent there. */
export function parentOf(terminal: Json): string | null {
  const parent = String(terminal.parent ?? "");
  const address = String(terminal.address ?? "");
  return parent && address.includes("/") && !parent.includes("/") ? `${address.split("/")[0]}/${parent}` : parent || null;
}

/** hc ls gives no labels: a helper is also told by its parent, another terminal of the same task. */
export function isHelper(terminal: Json, mine: Set<string>): boolean {
  if (!terminal.parent) return false;
  const role = terminal.labels?.[LABELS.role];
  const parent = parentOf(terminal);
  return HELPER_ROLES.includes(role) || (parent !== null && mine.has(parent));
}

/**
 * The terminals of one task incarnation, split into its agents and its helpers. `since` is the
 * task's creation: a terminal from an older incarnation is not this task's.
 */
export async function liveOfTask(run: RuntimeRunner, key: string, since?: number | null): Promise<{ agents: Json[]; helpers: Json[] }> {
  const listed = await runtimeJson(run, "hc", ["ls", "--label", `herdr.task=${key}`, "--json"]);
  const terminals = (listed?.terminals ?? []).filter((terminal: Json) => {
    const live = terminal.state === "live" && (since === undefined || since === null || typeof terminal.created_ms !== "number");
    return live || (typeof terminal.created_ms === "number" && since !== undefined && since !== null && terminal.created_ms >= since);
  });
  const mine = new Set<string>(terminals.map((terminal: Json) => String(terminal.address)));
  const labelled = terminals.map((terminal: Json) => ({ ...terminal, labels: { ...(terminal.labels ?? {}), [LABELS.task]: key } }));
  return {
    agents: labelled.filter((terminal: Json) => !isHelper(terminal, mine)),
    helpers: labelled.filter((terminal: Json) => isHelper(terminal, mine)),
  };
}

/** hc ls supplies agent and status; hc get supplies the foreground and the full labels. */
export async function detail(run: RuntimeRunner, terminal: Json): Promise<Json> {
  const found = await runtimeJson(run, "hc", ["get", String(terminal.address), "--json"]).catch(() => null);
  return found && Object.keys(found).length > 0 ? { ...terminal, ...found } : terminal;
}

/** One live helper, without turning its role into a Task verdict. */
export function subagentView(agent: Json): Json {
  const labels = agent.labels ?? {};
  const status = agent.status && typeof agent.status === "object" ? agent.status.state : agent.status;
  const raw = labels[LABELS.agent] ?? agent.agent ?? null;
  const base = raw == null ? "" : String(raw).split("/").at(-1)!;
  const text = base === "claude-code" ? "claude" : base === "oh-my-pi" ? "omp" : base;
  const cli = !text ? null : ["claude", "codex", "omp", "pi"].includes(text) ? text : text.includes("codex") ? "codex" : "claude";
  return {
    address: agent.address, parent: agent.parent ?? null, role: labels[LABELS.role] ?? "helper", agent: cli,
    name: agent.name ?? null,
    status: status === "working" ? "working" : status === "blocked" ? "needs" : "done",
    at: agent.created_ms ?? null,
  };
}

/** An agent runs in its terminal: the foreground is not a shell, or a shell with an agent under it. */
export function agentRunning(terminal: Json): boolean {
  const foreground = terminal.foreground?.name ?? "";
  const name = foreground ? foreground.split("/").at(-1)! : "";
  const working = ["working", "blocked"].includes(String(statusState(terminal)));
  if (foreground && !SHELLS.has(name)) return true;
  if (foreground) {
    // A wrapping shell can hide the real agent, and a bare shell can keep a stale working status.
    const pid = terminal.foreground?.pid;
    if (pid) {
      const children = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8", timeout: 1_000, killSignal: "SIGKILL" });
      if (children.status === 0 && children.stdout.trim()) return true;
    }
    if (working && !pid) return true;
    return !SHELLS.has(name);
  }
  if (working) return true;
  return Boolean(terminal.agent) && !SHELLS.has(terminal.agent);
}
