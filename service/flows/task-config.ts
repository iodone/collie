// `config`: what a folder's list is called and how it runs.
//
// --prefix renames the list's ids (2 to 5 letters, free on this machine), and the running tasks'
// tabs say the new id afterwards.

import { MAX_RUNNING, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { retagTabs, type Window } from "../../plugins/herdr/tabs.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, prefixesInUse, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { worktreesOn } from "./task-again.ts";

export type ConfigOptions = { root: StoreRoot; settings: Json; folder?: string; prefix?: string; run: RuntimeRunner; window?: Window };
export type ConfigResult = { ok: true; view: Json } | { ok: false; reason: string };

/** A folder's list as it is, after --prefix when one was given. */
export async function configTask(options: ConfigOptions): Promise<ConfigResult> {
  const folder = options.folder ?? process.cwd();
  const loc = locate(options.root, folder);
  const store = openStore(options.root, loc);
  let committed = false;
  let renamed = false;
  try {
    store.data.config ??= {};
    if (options.prefix !== undefined) {
      const next = options.prefix.trim().toUpperCase();
      if (!/^[A-Z]{2,5}$/.test(next)) throw new Error("A prefix is 2 to 5 letters, like HAT.");
      const owner = prefixesInUse(options.root, store.path)[next];
      if (owner) throw new Error(`${next} is taken by ${owner}.`);
      if (next !== store.prefix) {
        store.data.prefix = next;
        store.dirty = renamed = true;
      }
    }
    const layers = { settings: options.settings, folder: loc.folder };
    const view: Json = {
      folder: loc.folder,
      prefix: store.prefix,
      max_running: Number(settingsFor(settingsLayers(layers)).tasks?.max_running) || MAX_RUNNING,
      settings: settingsFor(settingsLayers(layers)),
      worktrees: worktreesOn({ settings: options.settings, folder: loc.folder, kind: loc.kind }),
      rename: [],
    };
    if (renamed) view.rename = await retagTabs({ store, run: options.run, ...(options.window ? { window: options.window } : {}) });
    committed = store.dirty;
    return { ok: true, view };
  } finally {
    store.close(committed);
  }
}
