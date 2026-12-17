// `add`: a new task in a folder's list.
//
// A task that works in a git worktree records the branch it starts from and the branch it will
// have, both now; a later start makes the worktree from them. What this port still cannot do is
// --at / --in (a scheduled start): that declines. A dependency on another machine or list is
// refused: a task depends on tasks in its own list. (One that already carries such a dependency
// still waits on it; the wait reads the other list, or asks the other machine.)

import { existsSync, readFileSync } from "node:fs";
import { bare, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { viewTask } from "../../kernel/task.ts";
import { dependencyParts, isForeign, parseDependsOn, setDependsOn } from "../../kernel/task-deps.ts";
import { setOpts } from "../../kernel/task-options.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { callerSpace, defaultSpace } from "../../plugins/herdr/space.ts";
import { whenFrom, startsWords } from "../../kernel/when.ts";
import { locate, openStore, readList, storePath, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { LABELS } from "../../kernel/labels.ts";
import { retagTabs, type Window } from "../../plugins/herdr/tabs.ts";
import { git, setBase, setBranch } from "../../plugins/task/worktree.ts";
import { logReader } from "../../plugins/agent/words.ts";
import { argValue, argValues, hasFlag } from "../../kernel/args.ts";
import { readBrief } from "../../plugins/state/brief.ts";

export type AddFlags = {
  prompt?: string; promptFile?: string; promptRef?: string; space?: string;
  agent?: string; model?: string; effort?: string; fast?: string; perm?: string; set?: string[];
  startNotes?: string; finishNotes?: string; dependsOn?: string;
  here?: boolean; worktree?: boolean; base?: string; branch?: string; at?: string; in?: string;
};
export type AddOptions = {
  /** Herdr's window, as far as renaming a tab goes; this machine's when it is not given. */
  window?: Window; root: StoreRoot; settings: Json; folder?: string; title: string; flags: AddFlags; now?: number; run: RuntimeRunner };
export type AddResult = { ok: true; view: Json } | { ok: false; reason: string };

/** add's flags, as the command line carries them. */
export function addFlagsFromArgv(rest: string[]): AddFlags {
  return {
    prompt: argValue(rest, "--prompt"), promptFile: argValue(rest, "--prompt-file"), promptRef: argValue(rest, "--prompt-ref"),
    space: argValue(rest, "--space"),
    agent: argValue(rest, "--agent"), model: argValue(rest, "--model"), effort: argValue(rest, "--effort"), fast: argValue(rest, "--fast"), perm: argValue(rest, "--perm"),
    set: argValues(rest, "--set"), startNotes: argValue(rest, "--start-notes"), finishNotes: argValue(rest, "--finish-notes"),
    dependsOn: argValue(rest, "--depends-on"), here: hasFlag(rest, "--here"), worktree: hasFlag(rest, "--worktree"),
    base: argValue(rest, "--base"), branch: argValue(rest, "--branch"), at: argValue(rest, "--at"), in: argValue(rest, "--in"),
  };
}

export async function addTask(options: AddOptions): Promise<AddResult> {
  const { flags } = options;
  const loc = locate(options.root, options.folder ?? process.cwd());
  if (flags.worktree && loc.kind !== "repo") throw new Error("Worktrees need a git repo; this folder isn't one.");
  const data = readList(options.root, storePath(options.root, loc.folder).slug);

  const now = options.now ?? Date.now();
  const space = flags.space ? bare(flags.space) : await callerSpace(options.run);
  const cfg = settingsFor(settingsLayers({ settings: options.settings, folder: loc.folder, space: space ?? undefined }));
  // The person's setting wins: worktrees off for this repo means in the folder, --worktree or not.
  const mode = flags.here || loc.kind !== "repo" || cfg.tasks.worktrees === false ? "here" : "worktree";
  const refs = flags.dependsOn === undefined ? null : parseDependsOn(data?.prefix ?? "", flags.dependsOn);
  const foreign = (refs ?? []).filter((ref) => isForeign(data?.prefix ?? "", dependencyParts(data?.prefix ?? "", ref)));
  if (foreign.length > 0) {
    throw new Error(`a task depends on tasks in its own list; ${foreign.join(", ")} is on another machine or list`);
  }

  const store = openStore(options.root, loc);
  let committed = false;
  try {
    const task: Json = {
      id: store.data.next, title: options.title.trim(), prompt: flags.prompt ?? "", mode, state: "todo",
      created_at: now, started_at: null, ready_at: null, done_at: null, done_by: null,
      space: space || null, project: null, worktree: null, branch: null, base: null, start: null,
      agents: [], progress: null, summary: null, details: null, proof: null, depends_on: [],
    };
    if (flags.promptFile) task.prompt = readFileSync(flags.promptFile, "utf8");
    // The brief the service rendered, by its ref: no file was written for it.
    if (flags.promptRef) {
      const brief = readBrief(options.root.db, flags.promptRef);
      if (brief === null) throw new Error(`no brief ${flags.promptRef}`);
      task.prompt = brief;
    }
    store.data.next += 1;
    store.data.tasks.push(task);
    store.dirty = true;
    setOpts(task, { agent: flags.agent, model: flags.model, effort: flags.effort, fast: flags.fast, perm: flags.perm, set: flags.set });
    // Where it branches from and the branch it will have: a refusal leaves the list as it was.
    try {
      setBase({ run: git, main: loc.folder, task, ref: store.ref(task), base: flags.base, spaceBase: cfg.tasks.base, isNew: true });
      if (flags.branch !== undefined) {
        setBranch({ run: git, main: loc.folder, task, ref: store.ref(task), name: flags.branch, tasks: store.data.tasks, refOf: (other) => store.ref(other) });
      }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    for (const which of ["start", "finish"] as const) {
      const value = flags[`${which}Notes`];
      if (value !== undefined && value.trim()) task[`${which}_notes`] = value.trim();
    }
    if (refs) {
      setDependsOn({ list: { prefix: store.prefix, tasks: store.data.tasks, ref: (item) => store.ref(item) }, task, refs });
    }
    // --at / --in: it starts later, and the queue it joins is the Space it was added in (the
    // caller's, when it was given none).
    let starts: string | undefined;
    if (flags.at !== undefined || flags.in !== undefined) {
      const at = whenFrom({ ...(flags.at === undefined ? {} : { at: flags.at }), ...(flags.in === undefined ? {} : { within: flags.in }), now });
      task.scheduled_for = at;
      task.queue = { space: space || await defaultSpace(options.run) };
      starts = startsWords(at, now);
    }
    const view = viewTask({
      identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: store.loc.folder },
      task, now, mutable: false,
      read: logReader({ task, now, home: process.env.HOME ?? "" }),
    });
    committed = true;
    return { ok: true, view, ...(starts === undefined ? {} : { reason: starts }) };
  } finally {
    store.close(committed);
    // A list that just got its prefix says so on its running tasks' tabs.
    if (committed && store.newPrefix) await retagTabs({ store, run: options.run, ...(options.window ? { window: options.window } : {}) });
  }
}
