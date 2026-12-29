// Why a start has to wait: what a task depends on, and how many tasks are at work in its list.
//
// Shared by the start that queues a task and by the reads that explain a queued one. Whether the
// machine itself has room is not answered here — a caller that gets null hands the start back.

import { atWork, pendingDependencies, queueReason, startedMomentsAgo } from "../../kernel/queue.ts";
import { dependencyParts } from "../../kernel/task-deps.ts";
import { MAX_RUNNING, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { agentRunning, liveOfTask } from "../../plugins/herdr/agents.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { prefixesInUse, readList, storePath, type Json, type Store, type StoreRoot } from "../../plugins/task/store.ts";

/** Whether any of a task's live agents is at work, as herdr's list tells it: no per-terminal read. */
async function anyAgentRunning(run: RuntimeRunner, key: string, since?: number): Promise<boolean> {
  const { agents } = await liveOfTask(run, key, since);
  return agents.some(agentRunning);
}

/** How long a machine's answer about a dependency is kept before it is asked again. */
const EXT_EVERY = 60_000;

/** What another machine says about a dependency, asked through herdr; null when it has no such
 *  task. Anything else that goes wrong is an error the caller turns into "unknown". */
async function askMachine(input: { run: RuntimeRunner; machine: string; ref: string }): Promise<string | null> {
  let stdout = "";
  try {
    stdout = await input.run("hc", ["exec", "--on", input.machine, "--", "collie", "task", "show", input.ref, "--json"]);
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replace(/^[\w.]*Fail: /, "").trim();
    throw new Error(message.split("\n").at(-1) || `Couldn't ask ${input.machine}.`);
  }
  let data: Json | null = null;
  try { data = JSON.parse(stdout || ""); } catch { data = null; }
  if (data && typeof data === "object" && data.state) return String(data.state);
  const error = data?.error;
  if (typeof error === "string" && (error.includes("No task") || error.includes("isn't a task"))) return null;
  throw new Error(typeof error === "string" ? error : `Couldn't ask ${input.machine}.`);
}

/** Every dependency's state: this list's own task, another list on this machine, or another
 *  machine (whose answers are kept for a minute, as scheduler metadata). */
export async function dependencyStates(input: {
  root: StoreRoot; store: Store; task: Json; run: RuntimeRunner; now: number;
  /** How many machines may still be asked; [3] for a pass, none for a single start. */
  budget?: [number];
}): Promise<Map<string, string | null>> {
  const { store, task, now } = input;
  const states = new Map<string, string | null>();
  for (const ref of task.depends_on ?? []) {
    const dep = dependencyParts(store.prefix, ref);
    if (!dep.machine) {
      if (dep.prefix === store.prefix) {
        states.set(dep.ref, store.data.tasks.find((item: Json) => item.id === dep.id)?.state ?? null);
        continue;
      }
      const folder = prefixesInUse(input.root)[dep.prefix];
      if (!folder) { states.set(dep.ref, null); continue; }
      const data = readList(input.root, storePath(input.root, folder).slug);
      if (!data) throw new Error(`Couldn't read ${dep.ref}'s list.`);
      states.set(dep.ref, data.tasks?.find((item: Json) => item.id === dep.id)?.state ?? null);
      continue;
    }
    const checks = (store.data.dependency_checks ??= {}) as Json;
    const cached = checks[dep.ref] ?? {};
    if (now - (cached.checked || 0) < EXT_EVERY || (input.budget && input.budget[0] <= 0)) {
      states.set(dep.ref, cached.state || "unknown");
      continue;
    }
    if (input.budget) input.budget[0] -= 1;
    let row: Json;
    try {
      row = { state: (await askMachine({ run: input.run, machine: dep.machine, ref: dep.ref })) ?? "gone", checked: now };
    } catch (error) {
      row = { state: "unknown", checked: now, error: error instanceof Error ? error.message : String(error) };
    }
    checks[dep.ref] = row;
    store.dirty = true;
    states.set(dep.ref, row.state);
  }
  return states;
}

/** Why this task's start waits, or null when nothing the task layer sees holds it. */
export async function waitReason(input: {
  root: StoreRoot; settings: Json; store: Store; task: Json; now: number; run: RuntimeRunner;
  /** Whether one of a task's live agents is at work; a list passes its own projection so a queued
   *  todo does not ask herdr again for every running task it counts. */
  anyRunning?: (task: Json) => Promise<boolean>;
}): Promise<string | null> {
  const { store, task, now } = input;
  const states = await dependencyStates({ root: input.root, store, task, run: input.run, now });
  const pending = pendingDependencies({ task, prefix: store.prefix, stateOf: (dep) => states.get(dep.ref) ?? null });

  // A dependency that still waits answers it; the list's concurrency is only counted when none does.
  let running = 0;
  for (const other of pending.length > 0 ? [] : store.data.tasks) {
    // Only a running task can be at work, and herdr is asked only for one that did not just start.
    if (other === task || other.state !== "running") continue;
    const anyRunning = startedMomentsAgo(other, now)
      ? false
      : await (input.anyRunning ? input.anyRunning(other) : anyAgentRunning(input.run, store.key(other), other.created_at));
    if (atWork({ task: other, now, anyRunning })) running += 1;
  }

  const layers = { settings: input.settings, folder: store.loc.folder, ...(task.space ? { space: task.space } : {}) };
  const maxRunning = Number(settingsFor(settingsLayers(layers)).tasks?.max_running) || MAX_RUNNING;
  return queueReason({ pending, running, maxRunning });
}

/** A queued todo that is not scheduled: the reads that explain why it waits. */
export const explainsWait = (task: Json): boolean => task.state === "todo" && Boolean(task.queued_at) && !task.scheduled_for;
