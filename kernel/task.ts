// What a Task looks like to a reader: the stored facts plus the projection over them.
// Pure: the store's identity and the clock are passed in.
//

import { taskStatus } from "./task-status.ts";
import { LABELS } from "./labels.ts";

export type Json = Record<string, any>;

export const STATUSES: Record<string, string> = { todo: "To do", working: "Working", needs: "Needs you", ready: "Ready", done: "Done" };

/** (status, needs, why): a live projection over the four stored Task states. */
const estimated = (progress: Json): boolean => typeof progress.left === "number";

/** The driver's latest progress; null outside running execution. */
export function reportOf(task: Json, status: string, now: number): Json | null {
  const progress = task.progress;
  if (!progress || (status !== "working" && status !== "needs") || task.state !== "running") return null;
  let left: number | null = null;
  if (estimated(progress)) {
    const remaining = Math.max(0, progress.left - ((progress.paused_at || now) - (progress.at ?? now)));
    left = remaining < 60_000 ? 0 : Math.ceil(remaining / 60_000);
  }
  return { text: progress.text ?? "", done: progress.done ?? null, left, paused: status === "needs" };
}

/** Pauses the estimated-time clock while a task needs input. Returns true when it changed the task. */
export function progressClock(task: Json, status: string, now: number): boolean {
  const progress = task.progress;
  if (!progress) return false;
  if (status === "needs" && !progress.paused_at) {
    progress.paused_at = now;
    return true;
  }
  if (status !== "needs" && progress.paused_at) {
    progress.at = (progress.at ?? now) + now - progress.paused_at;
    delete progress.paused_at;
    return true;
  }
  return false;
}

export type TaskIdentity = { key: string; prefix: string; ref: string; folder: string };

/**
 * The document a command prints for one task. `live` is the task's running agents, already
 * detailed; `helpers` its live helper agents, for the subagent rows. A status this port cannot
 * project yet throws: the caller asks unportedReason() first.
 */
export function viewTask(input: {
  identity: TaskIdentity; task: Json; agents?: Json[]; running?: Json[]; helpers?: Json[]; known?: boolean;
  now: number; mutable?: boolean; onChange?: () => void;
}): Json {
  const { identity, task, now } = input;
  const agents = input.agents ?? [];
  const running = input.running ?? [];
  const projected = taskStatus(task, agents, now);
  if ("unported" in projected) throw new Error(projected.unported);
  const { status, needs, why } = projected;
  const view: Json = { ...task, depends_on: [...(task.depends_on ?? [])], key: identity.key, folder: identity.folder, status, needs, why };
  view.own_work = false;
  if (input.mutable !== false && progressClock(task, status, now)) input.onChange?.();
  view.report = reportOf(task, status, now);
  view.status_text = STATUSES[status];
  view.live = running.map((agent) => ({
    address: agent.address,
    status: agent.status && typeof agent.status === "object" ? agent.status.state ?? null : agent.status ?? null,
    tab: agent.labels?.[LABELS.tab] ?? null,
    role: agent.labels?.[LABELS.role] ?? "worker",
  }));
  // Its helpers are shown only when its own agents are running and the task is in flight.
  const inFlight = (task.state === "running" || task.state === "ready") && running.length > 0;
  view.subagents = input.known !== false && inFlight ? (input.helpers ?? []) : [];
  view.ref = identity.ref;
  view.prefix = identity.prefix;
  return view;
}
