// The tick's own pass: a scheduled task that is due joins the queue, a queued task starts while
// its list has room, and a todo that declared its dependencies starts once they are all done.
//
// What it cannot answer it declines, with the reason: a dependency on another machine, and whether
// this machine has room (that is the machine's own sampling, which the service does not judge here
// — a caller passes it, and a caller that cannot declines).

import { atWork, pendingDependencies, startedMomentsAgo } from "../../kernel/queue.ts";
import { MAX_RUNNING, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { workerArgv } from "../../kernel/task-options.ts";
import { agentRunning, liveOfTask } from "../../plugins/herdr/agents.ts";
import type { LaunchMachine } from "../../plugins/herdr/launch.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, prefixesInUse, readList, storePath, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { beginTask } from "./task-again.ts";
import { dependencyStates } from "./task-wait.ts";
import { machineHold } from "../../plugins/machine/sample.ts";
import { defaultSpace } from "../../plugins/herdr/space.ts";

export type TickOptions = {
  root: StoreRoot; settings: Json; now: number; run: RuntimeRunner; home: string;
  machine: LaunchMachine; templates: string; worktreesRoot: string;
  /** Why new tasks wait on this machine now, or null; the machine's own answer when it is not given. */
  machineHold?: (() => string | null) | null;
  /** The lists to tick; every list in the root when it is not given. */
  folders?: string[];
};
export type TickResult = { ok: true; report: { due: string[]; started: Json[] } } | { ok: false; reason: string };

/** A todo that wants to run: one put in the queue, or one that declared what it waits for. */
const runnableTodo = (task: Json): boolean =>
  task.state === "todo" && !task.scheduled_for
  && (Boolean(task.queued_at) || (Array.isArray(task.depends_on) && task.depends_on.length > 0));

/** Marks due todo tasks as runnable, and starts the runnable ones while there is room. */
export async function tickRunnable(options: TickOptions): Promise<TickResult> {
  const report = { due: [] as string[], started: [] as Json[] };
  const folders = options.folders ?? Object.values(prefixesInUse(options.root));
  for (const folder of folders) {
    let loc;
    try { loc = locate(options.root, folder); } catch { continue; }
    const data = readList(options.root, storePath(options.root, loc.folder).slug);
    // Only a list with something to start or to make runnable is worth opening.
    if (!data || !Array.isArray(data.tasks)) continue;
    if (!data.tasks.some((task: Json) => runnableTodo(task) || (task.state === "todo" && task.scheduled_for))) continue;

    const store = openStore(options.root, loc);
    let committed = false;
    try {
      // Due: a scheduled task joins the queue without another Task state.
      for (const task of store.data.tasks) {
        if (task.state === "todo" && task.scheduled_for && task.scheduled_for <= options.now) {
          task.queued_at = task.scheduled_for;
          delete task.scheduled_for;
          store.dirty = true;
          report.due.push(store.ref(task));
        }
      }
      const runnable = store.data.tasks
        .filter(runnableTodo)
        .sort((a: Json, b: Json) =>
          (a.queued_at ?? Number.MAX_SAFE_INTEGER) - (b.queued_at ?? Number.MAX_SAFE_INTEGER));
      if (runnable.length === 0) { committed = store.dirty; continue; }

      let count = 0;
      for (const other of store.data.tasks) {
        if (other.state !== "running") continue;
        const anyRunning = startedMomentsAgo(other, options.now)
          ? false
          : (await liveOfTask(options.run, store.key(other), other.created_at)).agents.some(agentRunning);
        if (atWork({ task: other, now: options.now, anyRunning })) count += 1;
      }
      const layers = { settings: options.settings, folder: loc.folder };
      const maxRunning = Number(settingsFor(settingsLayers(layers)).tasks?.max_running) || MAX_RUNNING;

      const budget: [number] = [3];
      for (const task of runnable) {
        let pending: string[];
        try {
          const states = await dependencyStates({ root: options.root, store, task, run: options.run, now: options.now, budget });
          pending = pendingDependencies({ task, prefix: store.prefix, stateOf: (dep) => states.get(dep.ref) ?? null });
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message : String(error) };
        }
        if (pending.length > 0 || count >= maxRunning) {
          // Nothing to say about why it waits: whatever a pass wrote before is no longer true.
          if (task.held !== undefined) { delete task.held; store.dirty = true; }
          continue;
        }
        const held = (options.machineHold
          ?? (() => machineHold({ settings: options.settings, home: options.root.home, storeDir: options.root.dir })))();
        if ((task.held ?? null) !== held) {
          if (held) task.held = held; else delete task.held;
          store.dirty = true;
        }
        if (held) continue;

        const plan = task.queue ?? {};
        try {
          // The plan's, the task's, then the caller's: with none of them there is no space to start
          // in, and the pass says so the way a start does.
          const space = plan.space || task.space || await defaultSpace(options.run);
          const argv = Array.isArray(plan.argv) && plan.argv.length > 0
            ? plan.argv.map(String)
            : workerArgv({ settings: options.settings, folder: loc.folder, space, task });
          const agent = await beginTask({
            store, task, space, argv,
            now: options.now, run: options.run, settings: options.settings, machine: options.machine,
            templates: options.templates, worktreesRoot: options.worktreesRoot,
            main: loc.folder, kind: loc.kind, parent: plan.parent ?? null,
          });
          count += 1;
          report.started.push({ folder: loc.folder, id: task.id, ref: store.ref(task), terminal: agent.address });
        } catch (error) {
          // A start that fails says why on the task; the queue goes on.
          task.attention = `Couldn't start: ${error instanceof Error ? error.message : String(error)}`;
          store.dirty = true;
        }
      }
      committed = store.dirty;
    } finally {
      store.close(committed);
    }
  }
  return { ok: true, report };
}
