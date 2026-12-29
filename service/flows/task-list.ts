// `list`: every folder's tasks, or one folder's, as the documents a reader gets.
//
// A running or ready task is projected over its live agents, and a queued todo says why it waits.
// What this port cannot answer yet — a live agent's session, a status that reads an agent's log, a
// list without an id prefix — is declined, and nothing is written.

import { existsSync, statSync } from "node:fs";
import { viewTask } from "../../kernel/task.ts";
import type { StatusReader } from "../../kernel/task-status.ts";
import { logReader } from "../../plugins/agent/words.ts";
import { agentRunning, detail, liveOfTask, subagentView } from "../../plugins/herdr/agents.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { isTaskList, locate, openStore, readList, storeFiles, storePath, type Json, type Loc, type StoreRoot, type Task } from "../../plugins/task/store.ts";
import { refreshSessions } from "../../plugins/herdr/sessions.ts";
import { waitReason } from "./task-wait.ts";
import { retagTabs, type Window } from "../../plugins/herdr/tabs.ts";

const SLIM = [
  "id", "key", "ref", "title", "state", "status", "needs", "why", "created_at", "started_at", "ready_at", "done_at", "done_by",
  "worktree", "branch", "base", "start", "base_set", "agents", "live", "depends_on",
  "progress", "summary", "details", "proof", "space", "project",
];

export type ListOptions = {
  /** Herdr's window, as far as renaming a tab goes; this machine's when it is not given. */
  window?: Window; root: StoreRoot; folder?: string; all?: boolean; slim?: boolean; archived?: boolean; now?: number; run: RuntimeRunner;
  /** The person's settings, and whether this machine has room: what a queued todo's reason needs. */
  settings?: Json; machineHold?: (() => string | null) | null;
};
export type ListResult = { ok: true; groups: Json[] } | { ok: false; reason: string };

/** What a task's live agents look like right now, as the list and show read them. */
export type LiveProjection = { running: Json[]; helpers: Json[]; read: StatusReader };

/** A task's live agents, the ones running, and its helpers' rows; `reason` when it cannot be projected. */
export async function liveProjection(input: {
  task: Task; key: string; run: RuntimeRunner; now: number; always?: boolean;
  /** The list to record sessions in, and the home whose session files are read. */
  store?: Store; home?: string;
}): Promise<LiveProjection> {
  const { task, key, run, now } = input;
  const inFlight = task.state === "running" || task.state === "ready";
  // A list only reads the agents of a task in flight; show reads them whatever its state.
  const home = input.home ?? process.env.HOME ?? "";
  const none = { running: [] as Json[], helpers: [] as Json[], read: logReader({ task: input.task, now, home }) };
  if (!inFlight && !input.always) return none;
  const { agents } = await liveOfTask(run, key, task.created_at);
  const detailed: Json[] = [];
  for (const agent of agents) detailed.push(await detail(run, agent));
  // An agent's session is read from its process and kept on its row, so a later start can resume it.
  if (input.store && input.home && detailed.some((agent) => agent.foreground?.pid)) {
    await refreshSessions({ store: input.store, task, live: detailed, run, home: input.home });
  }
  const running = detailed.filter(agentRunning);
  const helpers: Json[] = [];
  if (inFlight && running.length > 0) {
    // Its helpers are read on their own: herdr's list, without this incarnation's filter.
    const found = await liveOfTask(run, key);
    for (const helper of found.helpers) helpers.push(subagentView(await detail(run, helper)));
  }
  return { running, helpers, read: logReader({ task, now, home, helpers }) };
}

export async function listTasks(options: ListOptions): Promise<ListResult> {
  const { root } = options;
  const folders = options.all
    ? storeFiles(root).filter(isTaskList).map((data) => (data as Json).folder as string)
    : [locate(root, options.folder ?? process.cwd()).folder];

  // Decide before opening anything: opening a list corrects it. Locate each folder once: every
  // lookup asks git for the checkout, and a list poll runs this on every mod's read.
  const locs: Loc[] = [];
  for (const folder of folders) {
    if (!existsSync(folder) || !statSync(folder).isDirectory()) continue;
    const loc = locate(root, folder);
    // A folder this root has no list for is empty: opening it corrects nothing and renames nothing.
    if (!readList(root, storePath(root, loc.folder).slug)) continue;
    locs.push(loc);
  }

  const now = options.now ?? Date.now();
  const groups: Json[] = [];
  for (const loc of locs) {
    const store = openStore(root, loc);
    let committed = false;
    try {
      const archived = store.data.tasks.filter((task) => Boolean(task.archived)).length;
      const tasks: Json[] = [];
      const projections = new Map<string, LiveProjection>();
      const liveFor = async (task: Task) => {
        const key = store.key(task);
        let live = projections.get(key);
        if (!live) {
          live = await liveProjection({ task, key, run: options.run, now, store, home: options.home ?? process.env.HOME ?? "" });
          projections.set(key, live);
        }
        return live;
      };
      for (const task of store.data.tasks) {
        if (Boolean(task.archived) !== Boolean(options.archived)) continue;
        const live = await liveFor(task);
        let view = viewTask({
          identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: store.loc.folder },
          task, running: live.running, helpers: live.helpers, read: live.read, known: true, now,
          onChange: () => { store.dirty = true; },
        });
        // A queued todo says why it waits: what its list holds it for, else whether the machine does.
        if (task.state === "todo" && task.queued_at && !task.scheduled_for) {
          let reason: string | null;
          try {
            reason = await waitReason({
              root: options.root, settings: options.settings ?? {}, store, task, now, run: options.run,
              anyRunning: async (other) => (await liveFor(other)).running.length > 0,
            });
          } catch (error) {
            return { ok: false, reason: error instanceof Error ? error.message : String(error) };
          }
          view.reason = reason ?? (options.machineHold ? options.machineHold() : null);
        }
        if (options.slim) view = Object.fromEntries(SLIM.filter((field) => field in view).map((field) => [field, view[field]]));
        tasks.push(view);
      }
      if (options.archived) tasks.sort((a, b) => (b.archived ?? 0) - (a.archived ?? 0));
      groups.push({
        folder: store.loc.folder, name: store.loc.name, kind: store.loc.kind, tasks,
        ...(options.archived ? {} : { archived }),
      });
      // Each list is written on its own success; one that throws leaves its file as it was.
      committed = true;
    } finally {
      store.close(committed);
      // A list that just got its prefix says so on its running tasks' tabs.
      if (committed && store.newPrefix) await retagTabs({ store, run: options.run, ...(options.window ? { window: options.window } : {}) });
    }
  }
  return { ok: true, groups };
}
