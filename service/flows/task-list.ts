// `list`: every folder's tasks, or one folder's, as the documents a reader gets.
//
// Only lists this port can project are answered here: a running or ready task is projected over
// its live agents, a queued todo explains why it waits, and a list that still needs an id prefix
// renames its tabs. Those go back to the vendored command until their pieces are ported.

import { existsSync, statSync } from "node:fs";
import { viewTask } from "../../kernel/task.ts";
import { isTaskList, locate, openStore, readList, storeFiles, storePath, type Json, type StoreRoot, type Task } from "../../plugins/task/store.ts";

const SLIM = [
  "id", "key", "ref", "title", "state", "status", "needs", "why", "created_at", "started_at", "ready_at", "done_at", "done_by",
  "worktree", "branch", "base", "start", "base_set", "agents", "live", "depends_on",
  "progress", "summary", "details", "proof", "space", "project",
];

export type ListOptions = { root: StoreRoot; folder?: string; all?: boolean; slim?: boolean; archived?: boolean; now?: number };
export type ListResult = { ok: true; groups: Json[] } | { ok: false; reason: string };

/** Why a task is not projected here yet, or null when it is. */
function notPortedYet(task: Task): string | null {
  if (task.state === "running" || task.state === "ready") return `${task.state} tasks are projected over their live agents`;
  if (task.state === "todo" && task.queued_at && !task.scheduled_for) return "a queued todo explains why it waits";
  return null;
}

export function listTasks(options: ListOptions): ListResult {
  const { root } = options;
  const folders = options.all
    ? storeFiles(root).map((path) => readList(path)).filter(isTaskList).map((data) => (data as Json).folder as string)
    : [locate(root, options.folder ?? process.cwd()).folder];

  // Decide before opening anything: opening a list corrects it, and a list handed back must be
  // corrected the same way the vendored command corrects it.
  for (const folder of folders) {
    if (!existsSync(folder) || !statSync(folder).isDirectory()) continue;
    const path = storePath(root, locate(root, folder).folder).path;
    // A list that has no file yet is empty: opening it corrects nothing and renames nothing.
    if (!existsSync(path)) continue;
    const data = readList(path);
    // An unreadable list is the vendored command's error to raise, not a reason to step aside.
    if (!data) continue;
    if (!data.prefix) return { ok: false, reason: "a list without an id prefix renames its tabs" };
    for (const task of data.tasks ?? []) {
      const reason = notPortedYet(task);
      if (reason) return { ok: false, reason };
    }
  }

  const groups: Json[] = [];
  for (const folder of folders) {
    if (!existsSync(folder) || !statSync(folder).isDirectory()) continue;
    const store = openStore(root, locate(root, folder));
    let committed = false;
    try {
      const archived = store.data.tasks.filter((task) => Boolean(task.archived)).length;
      const tasks: Json[] = [];
      for (const task of store.data.tasks) {
        if (Boolean(task.archived) !== Boolean(options.archived)) continue;
        let view = viewTask({
          identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: store.loc.folder },
          task, now: options.now ?? Date.now(), onChange: () => { store.dirty = true; },
        });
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
    }
  }
  return { ok: true, groups };
}
