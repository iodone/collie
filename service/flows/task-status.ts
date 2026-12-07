// `status`: a running task's agent says what it is doing, how far along it is and the time left.
//
// The progress is written only after the task's live agents are read and found projectable: a
// status that would need an agent's log, or a live agent whose session is read from its process,
// is declined and nothing is written.

import { existsSync } from "node:fs";
import { viewTask } from "../../kernel/task.ts";
import { fit, parseLeft } from "../../kernel/task-status.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, readList, storePath, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { liveProjection } from "./task-list.ts";
import { resolveFolder } from "./task-show.ts";
import { retagTabs, type Window } from "../../plugins/herdr/tabs.ts";

export type StatusFlags = { text: string; done?: number; left?: string };
export type StatusOptions = {
  /** Herdr's window, as far as renaming a tab goes; this machine's when it is not given. */
  window?: Window; root: StoreRoot; settings: Json; folder?: string; ref: string; flags: StatusFlags; now?: number; run: RuntimeRunner };
export type StatusResult = { ok: true; view: Json } | { ok: false; reason: string };

export async function statusTask(options: StatusOptions): Promise<StatusResult> {
  const { flags } = options;
  const text = String(flags.text ?? "").split(/\s+/).filter(Boolean).join(" ");
  if (!text) {
    throw new Error("Say what you're doing: collie task status <id> \"Fixing the two failing tests\" --done 40 --left 5m");
  }
  if (flags.done !== undefined && !(flags.done >= 0 && flags.done <= 100)) throw new Error("--done is a percentage, 0 to 100.");
  const left = flags.left ? parseLeft(flags.left) : null;

  const loc = locate(options.root, resolveFolder(options.root, options.folder, options.ref));
  const path = storePath(options.root, loc.folder).path;
  const data = existsSync(path) ? readList(path) : null;

  const now = options.now ?? Date.now();
  const store = openStore(options.root, loc);
  let committed = false;
  try {
    const task = store.find(options.ref);
    if (task.state !== "running") {
      throw new Error(`${store.ref(task)} is ${task.state}; only a running task can report progress.`);
    }
    const live = await liveProjection({ task, key: store.key(task), run: options.run, now });
    if (live.reason) return { ok: false, reason: live.reason };

    const shown = fit(text);
    // set: when it was said ("at" moves on while it waits, for the minutes left).
    task.progress = {
      text: shown, at: now, set: now,
      ...(flags.done !== undefined ? { done: flags.done } : {}),
      ...(left !== null ? { left } : {}),
    };
    store.dirty = true;
    const view = viewTask({
      identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: store.loc.folder },
      task, agents: live.agents, running: live.running, helpers: live.helpers, known: true, now,
      onChange: () => { store.dirty = true; },
    });
    view.cut = shown !== text;
    committed = true;
    return { ok: true, view };
  } finally {
    store.close(committed);
    // A list that just got its prefix says so on its running tasks' tabs.
    if (committed && store.newPrefix) await retagTabs({ store, run: options.run, ...(options.window ? { window: options.window } : {}) });
  }
}
