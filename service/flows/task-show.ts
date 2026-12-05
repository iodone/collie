// `show`: one task, as the document a reader gets.
//
// Only what this port can project is answered here: a running or ready task is projected over its
// live agents, a queued todo explains why it waits, --evidence reads commits and checks, a live
// agent's session is recorded from its process, and a list that still needs an id prefix renames
// its tabs. Those go back to the vendored command until their pieces are ported.

import { existsSync } from "node:fs";
import { viewTask } from "../../kernel/task.ts";
import { taskSettings } from "../../kernel/task-options.ts";
import { agentRunning, detail, liveOfTask } from "../../plugins/herdr/agents.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, prefixesInUse, readList, storePath, type Json, type StoreRoot } from "../../plugins/task/store.ts";

export type ShowOptions = {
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
  if (task.state === "running" || task.state === "ready") return `${task.state} tasks are projected over their live agents`;
  if (task.state === "todo" && task.queued_at && !task.scheduled_for) return "a queued todo explains why it waits";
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
  if (options.evidence) return { ok: false, reason: "--evidence reads commits, changed files and checks" };
  const loc = locate(options.root, resolveFolder(options.root, options.folder, options.ref));
  // Decide before opening: opening a list corrects it.
  const path = storePath(options.root, loc.folder).path;
  const data = existsSync(path) ? readList(path) : null;
  if (data && !data.prefix) return { ok: false, reason: "a list without an id prefix renames its tabs" };

  const store = openStore(options.root, loc);
  let committed = false;
  try {
    const task = store.find(options.ref);
    const reason = notPortedYet(task);
    if (reason) return { ok: false, reason };
    const { agents } = await liveOfTask(options.run, store.key(task), task.created_at);
    const detailed: Json[] = [];
    for (const agent of agents) detailed.push(await detail(options.run, agent));
    if (detailed.some((agent) => agent.foreground?.pid)) {
      return { ok: false, reason: "a live agent's session is recorded from its process" };
    }
    const view = viewTask({
      identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: store.loc.folder },
      task, live: detailed.filter(agentRunning), now: options.now ?? Date.now(), onChange: () => { store.dirty = true; },
    });
    view.settings = taskSettings({ settings: options.settings, folder: store.loc.folder, task });
    committed = true;
    return { ok: true, view };
  } finally {
    store.close(committed);
  }
}
