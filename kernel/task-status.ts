import { LABELS } from "./labels.ts";
// A task's status as its live agents show it: a projection over the four stored states.
// Pure: the task, its live agents and the clock are passed in.
//
// Two branches read an agent's session log (a blocked agent's question, a quiet agent's own work
// and last words). They are answered through the StatusReader the caller passes in; without one
// they are reported as unported rather than answered differently.

export type Json = Record<string, any>;

export const STOPPED = "Agent stopped";
export const WORKING_AGAIN = "Working again";
export const REASONS: Record<string, string> = {
  plan: "Plan to approve", permission: "Asks permission", question: "Question for you",
  reply: "Waits for your reply", signed_out: "Signed out",
};
export const STARTING_MS = 90_000;
export const GRACE_MS = 20_000;
export const ON_IT_MS = 30 * 60_000;
export const LINE_MAX = 40;
export const SUMMARY_MAX = 160;

export const statusWord = (agent: Json): string | null =>
  (agent.status && typeof agent.status === "object" ? agent.status.state ?? null : agent.status ?? null);

/** One line of at most n characters, cut at a word ("…" at the end) when longer. */
export function fit(text: string, n = LINE_MAX): string {
  const flat = String(text ?? "").split(/\s+/).filter(Boolean).join(" ");
  if (flat.length <= n) return flat;
  let cut = flat.slice(0, n - 1);
  if (cut.includes(" ") && flat[n - 1] !== " ") cut = cut.slice(0, cut.lastIndexOf(" "));
  return `${cut.replace(/[\s,;:.-]+$/, "")}…`;
}

/** Time left as an agent writes it: 5m, 90s, 1h, 1h30m, 2 (minutes); in ms. */
export function parseLeft(text: string): number {
  const flat = String(text).trim().toLowerCase().replace(/ /g, "");
  if (/^\d+(?:\.\d+)?$/.test(flat)) return Math.trunc(Number(flat) * 60_000);
  const parts = [...flat.matchAll(/(\d+(?:\.\d+)?)(h|hr|hrs|hours?|m|min|mins|minutes?|s|sec|secs|seconds?)/g)];
  if (parts.length === 0 || parts.map((part) => part[1] + part[2]).join("") !== flat) {
    throw new Error(`--left takes a time like 5m, 90s or 1h30m, not "${text}".`);
  }
  const unit: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000 };
  return Math.trunc(parts.reduce((total, part) => total + Number(part[1]) * unit[part[2][0]], 0));
}

/** When its agents last changed status (ms; hc's status_ms), or 0 when none says. */
export function quietSince(live: Json[]): number {
  const values = live.map((agent) => agent.status_ms).filter((value): value is number => typeof value === "number");
  return values.length > 0 ? Math.max(...values) : 0;
}

/** Its agents went quiet under GRACE_MS ago. */
export const settling = (live: Json[], now: number): boolean => {
  const since = quietSince(live);
  return Boolean(since) && now - since < GRACE_MS;
};

/** At ready: {address: the first turn that is new work} for its agents now. */
export function readyTurns(live: Json[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const agent of live) {
    if (agent.address) out[agent.address] = (agent.turn ?? 0) + (statusWord(agent) === "working" ? 1 : 0);
  }
  return out;
}

/** A Ready task whose agent is at work again since it said ready. */
export function busyAgain(task: Json, live: Json[], now: number): boolean {
  if (task.state !== "ready") return false;
  const seen = task.ready_turns;
  if (seen === undefined && now - (task.ready_at ?? 0) < STARTING_MS) return false;
  return live.some((agent) => statusWord(agent) === "working"
    && agent.labels?.[LABELS.role] !== "reviewer"
    && (agent.turn ?? 0) >= ((seen ?? {})[agent.address] ?? 0));
}

/** Someone is on what needs the person: an agent at work, or its own status line said recently. */
export function onIt(task: Json, live: Json[], now: number): boolean {
  if (live.some((agent) => ["working", "blocked"].includes(statusWord(agent) ?? "") && agent.labels?.[LABELS.role] !== "reviewer")) return true;
  const progress = task.progress ?? {};
  const said = progress.set ?? 0;
  if (progress.by || live.length === 0 || !said) return false;
  const left = typeof progress.left === "number" ? progress.left : 0;
  return now - said < Math.max(ON_IT_MS, left);
}

/** An agent was started for it under STARTING_MS ago and hasn't ended. */
export function starting(task: Json, now: number): boolean {
  const agents = task.agents ?? [];
  const last = agents.length > 0 ? agents[agents.length - 1] : null;
  if (last?.ended) return false;
  const times = [task.started_at, last?.at].filter((value): value is number => typeof value === "number");
  return now - (times.length > 0 ? Math.max(...times) : 0) < STARTING_MS;
}

/** A provider retry's status line: "Provider overloaded · retry in 2m". */
export function retryLine(retry: Json, now: number): string {
  if (retry.due) return `${retry.reason} · retry in ${Math.max(1, Math.ceil((retry.due - now) / 60_000))}m`;
  return `${retry.reason} · retrying`;
}

export type StatusResult = { status: string; needs: string | null; why: string | null } | { unported: string };

/** What a task's status needs read from its agents' session logs and Herdr's held asks. */
export type StatusReader = {
  /** Why a blocked agent waits. */
  askReason: (agent: Json) => string;
  /** Its quiet agent is on its own work (a background job, a fresh status line that says so). */
  ownWork: (live: Json[]) => boolean;
  /** The agent's own words for why it waits (its status line), or null. */
  ownLine: (address?: string) => string | null;
  /** Why an agent that ended its turn without saying ready waits. */
  lastWords: (address?: string) => string;
};

/** (status, needs, why): a live projection over the four stored Task states. */
export function taskStatus(task: Json, live: Json[], now: number, read?: StatusReader): StatusResult {
  const state = task.state;
  if (state !== "running" && state !== "ready") return { status: state, needs: null, why: null };
  const states = live.map(statusWord);
  // What Herdr found that stops it: Needs you, unless its agent is already on it.
  if (task.attention && !onIt(task, live, now)) return { status: "needs", needs: "attention", why: task.attention };
  // Cut off by its provider: still Working while Herdr waits to tell it to carry on.
  const retry = state === "running" ? task.retry : null;
  if (retry && live.some((agent) => agent.address === retry.address) && (!states.includes("blocked") || retry.over)) {
    return retry.over ? { status: "needs", needs: "provider", why: retry.reason ?? null } : { status: "working", needs: null, why: retryLine(retry, now) };
  }
  if (states.includes("blocked")) {
    if (!read) return { unported: "a blocked agent's question is read from its log" };
    const blocked = live.find((agent) => statusWord(agent) === "blocked")!;
    return { status: "needs", needs: "asks", why: read.askReason(blocked) };
  }
  if (busyAgain(task, live, now)) return { status: "working", needs: null, why: WORKING_AGAIN };
  if (task.attention) return { status: "working", needs: null, why: state === "ready" ? WORKING_AGAIN : null };
  if (state === "ready") return { status: "ready", needs: null, why: null };
  // An agent that hasn't reported yet is starting: working.
  if (states.some((word) => !["idle", "done", "blocked"].includes(word ?? ""))) return { status: "working", needs: null, why: null };
  if (starting(task, now)) return { status: "working", needs: null, why: null };
  // Quiet without saying ready, but on its own work: Working, unless its last message asks the
  // person something.
  if (read && live.length > 0 && read.ownWork(live)) return { status: "working", needs: null, why: null };
  if (live.length > 0) {
    // Just gone quiet: still Working for a grace period, then its own work or its last words decide.
    if (settling(live, now)) return { status: "working", needs: null, why: null };
    if (!read) return { unported: "a quiet agent's own work and last words are read from its log" };
    return { status: "needs", needs: "reply", why: read.ownLine() ?? read.lastWords() };
  }
  return { status: "needs", needs: "stopped", why: STOPPED };
}

/** Why this task's status cannot be projected here yet, or null when it can. */
export function unportedReason(task: Json, live: Json[], now: number, read?: StatusReader): string | null {
  const result = taskStatus(task, live, now, read);
  return "unported" in result ? result.unported : null;
}
