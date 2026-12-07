// `show`: one task, as the document a reader gets.
//
// Only what this port can project is answered here: a running or ready task is projected over its
// live agents, a queued todo explains why it waits, --evidence reads commits and checks, a live
// agent's session is recorded from its process, and a list that still needs an id prefix renames
// its tabs. Those go back to the vendored command until their pieces are ported.

import { existsSync } from "node:fs";
import { viewTask } from "../../kernel/task.ts";
import { taskSettings } from "../../kernel/task-options.ts";

import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, prefixesInUse, readList, storePath, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { liveProjection } from "./task-list.ts";
import { explainsWait, waitReason } from "./task-wait.ts";
import { retagTabs, type Window } from "../../plugins/herdr/tabs.ts";
import { evidenceOf } from "../../plugins/task/evidence.ts";

export type ShowOptions = {
  /** Herdr's window, as far as renaming a tab goes; this machine's when it is not given. */
  window?: Window;
  root: StoreRoot;
  settings: Json;
  folder?: string;
  ref: string;
  evidence?: boolean;
  now?: number;
  run: RuntimeRunner;
};
export type ShowResult = { ok: true; view: Json } | { ok: false; reason: string };

/** Why a task is not shown here yet, or null when it is. */
function notPortedYet(task: Json): string | null {
  return null;
}

/** The list a command works on: --folder's, else the one whose prefix the id names, else the current folder's. */
export function resolveFolder(root: StoreRoot, folder: string | undefined, ref: string): string {
  if (folder) return folder;
  const match = /^([A-Za-z]+[0-9]*)-[Aa]?[0-9]+$/.exec(String(ref).trim());
  const byPrefix = match ? prefixesInUse(root)[match[1].toUpperCase()] : undefined;
  return byPrefix ?? process.cwd();
}

export async function showTask(options: ShowOptions): Promise<ShowResult> {

  const loc = locate(options.root, resolveFolder(options.root, options.folder, options.ref));
  // Decide before opening: opening a list corrects it.
  const path = storePath(options.root, loc.folder).path;
  const data = existsSync(path) ? readList(path) : null;

  const store = openStore(options.root, loc);
  let committed = false;
  try {
    const task = store.find(options.ref);
    const reason = notPortedYet(task);
    if (reason) return { ok: false, reason };
    const waiting = explainsWait(task);
    const live = await liveProjection({
      task, key: store.key(task), run: options.run, now: options.now ?? Date.now(), always: true,
      store, home: options.home ?? process.env.HOME ?? "",
    });
    if (live.reason) return { ok: false, reason: live.reason };
    const view = viewTask({
      identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: store.loc.folder },
      task, agents: live.agents, running: live.running, helpers: live.helpers, known: true,
      now: options.now ?? Date.now(), onChange: () => { store.dirty = true; },
    });
    view.settings = taskSettings({ settings: options.settings, folder: store.loc.folder, task });
    if (options.evidence) {
      view.evidence = evidenceOf({ store, task, root: options.root, ...(options.artifactsDir ? { artifactsDir: options.artifactsDir } : {}) });
    }
    if (waiting) view.reason = await waitReason({ root: options.root, settings: options.settings, store, task, now: options.now ?? Date.now(), run: options.run });
    committed = true;
    return { ok: true, view };
  } finally {
    store.close(committed);
    // A list that just got its prefix says so on its running tasks' tabs.
    if (committed && store.newPrefix) await retagTabs({ store, run: options.run, ...(options.window ? { window: options.window } : {}) });
  }
}
