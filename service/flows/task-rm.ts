// `rm`: a task leaves its list, and nothing else is touched.
//
// Its terminals and its worktree stay: the note says where the worktree is.

import { existsSync } from "node:fs";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { resolveFolder } from "./task-show.ts";

export type RmOptions = { root: StoreRoot; folder?: string; ref: string; run: RuntimeRunner };
export type RmResult = { ok: true; view: Json; note: string } | { ok: false; reason: string };

/** Removes a task from its list; other tasks stop waiting for it. */
export async function rmTask(options: RmOptions): Promise<RmResult> {
  const loc = locate(options.root, resolveFolder(options.root, options.folder, options.ref));
  const store = openStore(options.root, loc);
  let committed = false;
  try {
    const task = store.find(options.ref);
    const ref = store.ref(task);
    store.data.tasks = store.data.tasks.filter((item: Json) => item !== task);
    for (const other of store.data.tasks) {
      if ((other.depends_on ?? []).includes(ref)) {
        other.depends_on = (other.depends_on ?? []).filter((dep: string) => dep !== ref);
      }
    }
    store.dirty = true;
    committed = true;
    const note = task.worktree && existsSync(String(task.worktree)) ? ` Its worktree ${task.worktree} is still there.` : "";
    return { ok: true, view: { id: task.id, removed: true }, note };
  } finally {
    store.close(committed);
  }
}
