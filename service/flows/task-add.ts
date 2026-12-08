// `add`: a new task in a folder's list.
//
// A task that works in a git worktree records the branch it starts from and the branch it will
// have, both now; a later start makes the worktree from them. What this port still cannot do is
// --at / --in (a scheduled start) and a dependency on another machine or list: those decline.

import { existsSync, readFileSync } from "node:fs";
import { bare, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { viewTask } from "../../kernel/task.ts";
import { dependencyParts, isForeign, parseDependsOn, setDependsOn } from "../../kernel/task-deps.ts";
import { setOpts } from "../../kernel/task-options.ts";
import { runtimeJson, type RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, readList, storePath, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { LABELS } from "../../kernel/labels.ts";
import { retagTabs, type Window } from "../../plugins/herdr/tabs.ts";
import { git, setBase, setBranch } from "../../plugins/task/worktree.ts";

export type AddFlags = {
  prompt?: string; promptFile?: string; space?: string;
  agent?: string; model?: string; effort?: string; fast?: string; perm?: string; set?: string[];
  startNotes?: string; finishNotes?: string; dependsOn?: string;
  here?: boolean; worktree?: boolean; base?: string; branch?: string; at?: string; in?: string;
};
export type AddOptions = {
  /** Herdr's window, as far as renaming a tab goes; this machine's when it is not given. */
  window?: Window; root: StoreRoot; settings: Json; folder?: string; title: string; flags: AddFlags; now?: number; run: RuntimeRunner };
export type AddResult = { ok: true; view: Json } | { ok: false; reason: string };

const NOT_PORTED: [keyof AddFlags, string][] = [
  ["at", "--at schedules a start"],
  ["in", "--in schedules a start"],
];

/** add's flags, as the command line carries them. */
export function addFlagsFromArgv(rest: string[]): AddFlags {
  const value = (name: string): string | undefined => {
    const index = rest.indexOf(name);
    return index >= 0 ? rest[index + 1] : undefined;
  };
  const values = (name: string): string[] => rest.flatMap((arg, index) => (arg === name && rest[index + 1] !== undefined ? [rest[index + 1]] : []));
  return {
    prompt: value("--prompt"), promptFile: value("--prompt-file"), space: value("--space"),
    agent: value("--agent"), model: value("--model"), effort: value("--effort"), fast: value("--fast"), perm: value("--perm"),
    set: values("--set"), startNotes: value("--start-notes"), finishNotes: value("--finish-notes"),
    dependsOn: value("--depends-on"), here: rest.includes("--here"), worktree: rest.includes("--worktree"),
    base: value("--base"), branch: value("--branch"), at: value("--at"), in: value("--in"),
  };
}

/** The caller's own space from its labels (a pane's, a coordinator's behind a chat, a task agent's), or null. */
async function callerSpace(run: RuntimeRunner): Promise<string | null> {
  const me = process.env.HC_TERMINAL_ID;
  if (!me) return null;
  const terminal = await runtimeJson(run, "hc", ["get", me, "--json"]).catch(() => null);
  const labels = terminal?.labels ?? {};
  return labels[LABELS.space] ?? labels[LABELS.coordinatorSpace] ?? labels[LABELS.taskSpace] ?? null;
}

export async function addTask(options: AddOptions): Promise<AddResult> {
  const { flags } = options;
  for (const [flag, reason] of NOT_PORTED) {
    if (flags[flag] !== undefined && flags[flag] !== false) return { ok: false, reason };
  }
  const loc = locate(options.root, options.folder ?? process.cwd());
  if (flags.worktree && loc.kind !== "repo") throw new Error("Worktrees need a git repo; this folder isn't one.");
  const path = storePath(options.root, loc.folder).path;
  const data = existsSync(path) ? readList(path) : null;

  const now = options.now ?? Date.now();
  const space = flags.space ? bare(flags.space) : await callerSpace(options.run);
  const cfg = settingsFor(settingsLayers({ settings: options.settings, folder: loc.folder, space: space ?? undefined }));
  // The person's setting wins: worktrees off for this repo means in the folder, --worktree or not.
  const mode = flags.here || loc.kind !== "repo" || cfg.tasks.worktrees === false ? "here" : "worktree";
  const refs = flags.dependsOn === undefined ? null : parseDependsOn(data?.prefix ?? "", flags.dependsOn);
  if (refs?.some((ref) => isForeign(data?.prefix ?? "", dependencyParts(data?.prefix ?? "", ref)))) {
    return { ok: false, reason: "a dependency on another machine or list is read over there" };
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
    const view = viewTask({
      identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: store.loc.folder },
      task, now, mutable: false,
    });
    committed = true;
    return { ok: true, view };
  } finally {
    store.close(committed);
    // A list that just got its prefix says so on its running tasks' tabs.
    if (committed && store.newPrefix) await retagTabs({ store, run: options.run, ...(options.window ? { window: options.window } : {}) });
  }
}
