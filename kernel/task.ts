// What a Task looks like to a reader: the stored facts plus the projection over them.
// Pure: the store's identity and the clock are passed in.
//
// A task that is running or ready is projected over its live agents; that part lands with the
// port of the launch path, so taskStatus refuses those states for now.

export type Json = Record<string, any>;

export const STATUSES: Record<string, string> = { todo: "To do", working: "Working", needs: "Needs you", ready: "Ready", done: "Done" };

/** (status, needs, why): a live projection over the four stored Task states. */
export function taskStatus(task: Json, live: Json[] = []): { status: string; needs: string | null; why: string | null } {
  const state = task.state;
  if (state !== "running" && state !== "ready") return { status: state, needs: null, why: null };
  throw new Error(`taskStatus: ${state} tasks are projected over their live agents, which is not ported yet`);
}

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

/** The document a command prints for one task. `live` is the task's running agents, already detailed. */
export function viewTask(input: { identity: TaskIdentity; task: Json; live?: Json[]; now: number; mutable?: boolean; onChange?: () => void }): Json {
  const { identity, task, now } = input;
  const live = input.live ?? [];
  const { status, needs, why } = taskStatus(task, live);
  const view: Json = { ...task, depends_on: [...(task.depends_on ?? [])], key: identity.key, folder: identity.folder, status, needs, why };
  view.own_work = false;
  if (input.mutable !== false && progressClock(task, status, now)) input.onChange?.();
  view.report = reportOf(task, status, now);
  view.status_text = STATUSES[status];
  view.live = live.map((agent) => ({
    address: agent.address,
    status: agent.status && typeof agent.status === "object" ? agent.status.state ?? null : agent.status ?? null,
    tab: agent.labels?.["herdr.tab"] ?? null,
    role: agent.labels?.["herdr.role"] ?? "worker",
  }));
  view.subagents = [];
  view.ref = identity.ref;
  view.prefix = identity.prefix;
  return view;
}
