// `edit`: change a task's own fields.
//
// Only what this port can do is done here: --base, --branch, --at, --in, --here and --worktree
// change where and when a task runs, a running or ready task is projected over its live agents,
// a dependency on another machine or list is read over there, and renaming an agent's tab goes
// through herdr-app. Those go back to the vendored command.
//
// Every one of those decisions is made on the list as it is on disk, before the store is opened:
// a declined edit writes nothing.

import { existsSync, readFileSync } from "node:fs";
import { viewTask } from "../../kernel/task.ts";
import { dependencyParts, isForeign, parseDependsOn, setDependsOn } from "../../kernel/task-deps.ts";
import { parseRef } from "../../kernel/task-ref.ts";
import { setOpts, workerArgv } from "../../kernel/task-options.ts";
import { detail, liveOfTask } from "../../plugins/herdr/agents.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, readList, storePath, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { resolveFolder } from "./task-show.ts";
import { LABELS } from "../../kernel/labels.ts";
import { retagTabs, type Window } from "../../plugins/herdr/tabs.ts";
import { logReader } from "../../plugins/agent/words.ts";

export type EditFlags = {
  title?: string; prompt?: string; promptFile?: string;
  agent?: string; model?: string; effort?: string; fast?: string; perm?: string; set?: string[];
  startNotes?: string; finishNotes?: string; dependsOn?: string;
  base?: string; branch?: string; at?: string; in?: string; here?: boolean; worktree?: boolean;
};
export type EditOptions = {
  /** Herdr's window, as far as renaming a tab goes; this machine's when it is not given. */
  window?: Window; root: StoreRoot; settings: Json; folder?: string; ref: string; flags: EditFlags; now?: number; run: RuntimeRunner };
export type EditResult = { ok: true; view: Json } | { ok: false; reason: string };

const NOT_PORTED: [keyof EditFlags, string][] = [
  ["base", "--base picks the branch a worktree starts from"],
  ["branch", "--branch names a task's branch"],
  ["at", "--at schedules a start"],
  ["in", "--in schedules a start"],
  ["here", "--here changes where a task works"],
  ["worktree", "--worktree changes where a task works"],
];

/** edit's flags, as the command line carries them. */
export function editFlagsFromArgv(rest: string[]): EditFlags {
  const value = (name: string): string | undefined => {
    const index = rest.indexOf(name);
    return index >= 0 ? rest[index + 1] : undefined;
  };
  const values = (name: string): string[] => rest.flatMap((arg, index) => (arg === name && rest[index + 1] !== undefined ? [rest[index + 1]] : []));
  return {
    title: value("--title"), prompt: value("--prompt"), promptFile: value("--prompt-file"),
    agent: value("--agent"), model: value("--model"), effort: value("--effort"), fast: value("--fast"), perm: value("--perm"),
    set: values("--set"), startNotes: value("--start-notes"), finishNotes: value("--finish-notes"),
    dependsOn: value("--depends-on"), base: value("--base"), branch: value("--branch"),
    at: value("--at"), in: value("--in"), here: rest.includes("--here"), worktree: rest.includes("--worktree"),
  };
}

export async function editTask(options: EditOptions): Promise<EditResult> {
  const { flags } = options;
  for (const [flag, reason] of NOT_PORTED) {
    if (flags[flag] !== undefined && flags[flag] !== false) return { ok: false, reason };
  }
  const loc = locate(options.root, resolveFolder(options.root, options.folder, options.ref));
  const { slug, path } = storePath(options.root, loc.folder);
  const data = existsSync(path) ? readList(path) : null;
  const now = options.now ?? Date.now();

  if (data) {
    let number: number | null = null;
    try { number = parseRef(options.ref).number; } catch { number = null; }
    const stored = number === null ? undefined : (data.tasks ?? []).find((item: Json) => item.id === number);
    if (stored) {
      const title = flags.title === undefined ? stored.title : (flags.title.trim() || stored.title);
      if (title !== stored.title) {
        const { agents } = await liveOfTask(options.run, `${slug}#${stored.id}`, stored.created_at);
        for (const agent of agents) {
          const full = await detail(options.run, agent);
          if (full.labels?.[LABELS.tab]) return { ok: false, reason: "renaming an agent's tab is done through herdr-app" };
        }
      }
      if (flags.dependsOn !== undefined) {
        const refs = parseDependsOn(data.prefix, flags.dependsOn);
        const foreign = refs.filter((ref) => isForeign(data.prefix, dependencyParts(data.prefix, ref)));
        if (foreign.length > 0) {
          throw new Error(`a task depends on tasks in its own list; ${foreign.join(", ")} is on another machine or list`);
        }
      }
    }
  }

  const store = openStore(options.root, loc);
  let committed = false;
  try {
    const task = store.find(options.ref);
    task.title = flags.title === undefined ? task.title : (flags.title.trim() || task.title);
    if (flags.prompt !== undefined) task.prompt = flags.prompt;
    if (flags.promptFile) task.prompt = readFileSync(flags.promptFile, "utf8");
    const pick = ["agent", "model", "effort"].map((field) => task[field]);
    setOpts(task, { agent: flags.agent, model: flags.model, effort: flags.effort, fast: flags.fast, perm: flags.perm, set: flags.set });
    if (["agent", "model", "effort"].map((field) => task[field]).some((value, index) => value !== pick[index])) {
      // The next agent started for it runs on the new choice, a queued one too.
      task.pick_at = now;
      const queue = task.queue ?? {};
      if (queue.argv && !queue.custom) {
        queue.argv = workerArgv({ settings: options.settings, folder: store.loc.folder, space: queue.space, task });
      }
    }
    for (const which of ["start", "finish"] as const) {
      const value = flags[`${which}Notes`];
      if (value === undefined) continue;
      if (value.trim()) task[`${which}_notes`] = value.trim();
      else delete task[`${which}_notes`];
    }
    if (flags.dependsOn !== undefined) {
      const refs = parseDependsOn(store.prefix, flags.dependsOn);
      setDependsOn({ list: { prefix: store.prefix, tasks: store.data.tasks, ref: (item) => store.ref(item) }, task, refs });
    }
    if (task.mode !== "worktree" && !task.worktree) delete task.branch;
    store.dirty = true;

    const view = viewTask({
      identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: store.loc.folder },
      task, running: [], known: false, now, mutable: false,
      read: logReader({ task, now, home: process.env.HOME ?? "" }),
    });
    view.rename = [];
    committed = true;
    return { ok: true, view };
  } finally {
    store.close(committed);
    // A list that just got its prefix says so on its running tasks' tabs.
    if (committed && store.newPrefix) await retagTabs({ store, run: options.run, ...(options.window ? { window: options.window } : {}) });
  }
}
