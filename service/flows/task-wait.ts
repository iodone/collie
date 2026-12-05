// Why a start has to wait: what a task depends on, and how many tasks are at work in its list.
//
// Shared by the start that queues a task and by the reads that explain a queued one. Whether the
// machine itself has room is not answered here — a caller that gets null hands the start back.

import { atWork, pendingDependencies, queueReason, startedMomentsAgo } from "../../kernel/queue.ts";
import { MAX_RUNNING, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { agentRunning, liveOfTask } from "../../plugins/herdr/agents.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { prefixesInUse, readList, storePath, type Json, type Store, type StoreRoot } from "../../plugins/task/store.ts";

/** Whether any of a task's live agents is at work, as herdr's list tells it: no per-terminal read. */
async function anyAgentRunning(run: RuntimeRunner, key: string, since?: number): Promise<boolean> {
  const { agents } = await liveOfTask(run, key, since);
  return agents.some(agentRunning);
}

/** Why this task's start waits, or null when nothing the task layer sees holds it. Throws when a
 *  dependency has to be asked somewhere this layer cannot ask. */
export async function waitReason(input: {
  root: StoreRoot; settings: Json; store: Store; task: Json; now: number; run: RuntimeRunner;
}): Promise<string | null> {
  const { store, task, now } = input;
  const pending = pendingDependencies({
    task, prefix: store.prefix,
    stateOf: (dep) => {
      if (dep.machine) throw new Error(`a dependency on ${dep.machine} is asked there`);
      if (dep.prefix === store.prefix) return store.data.tasks.find((item: Json) => item.id === dep.id)?.state ?? null;
      const folder = prefixesInUse(input.root)[dep.prefix];
      if (!folder) return null;
      const data = readList(storePath(input.root, folder).path);
      if (!data) throw new Error(`Couldn't read ${dep.ref}'s list.`);
      return data.tasks?.find((item: Json) => item.id === dep.id)?.state ?? null;
    },
  });

  // A dependency that still waits answers it; the list's concurrency is only counted when none does.
  let running = 0;
  for (const other of pending.length > 0 ? [] : store.data.tasks) {
    // Only a running task can be at work, and herdr is asked only for one that did not just start.
    if (other === task || other.state !== "running") continue;
    const anyRunning = startedMomentsAgo(other, now) ? false : await anyAgentRunning(input.run, store.key(other), other.created_at);
    if (atWork({ task: other, now, anyRunning })) running += 1;
  }

  const layers = { settings: input.settings, folder: store.loc.folder, ...(task.space ? { space: task.space } : {}) };
  const maxRunning = Number(settingsFor(settingsLayers(layers)).tasks?.max_running) || MAX_RUNNING;
  return queueReason({ pending, running, maxRunning });
}

/** A queued todo that is not scheduled: the reads that explain why it waits. */
export const explainsWait = (task: Json): boolean => task.state === "todo" && Boolean(task.queued_at) && !task.scheduled_for;
