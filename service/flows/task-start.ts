// `start`: what a start decides before an agent exists.
//
// Only the scheduled path is answered here — a start that launches or resumes an agent, that names
// a branch, that carries its own argv, or that has to work out which Space it is in, goes back to
// the vendored command. Every decline is decided before the store is opened for writing, so the
// vendored command sees a list exactly as it left it.

import { bare, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { viewTask } from "../../kernel/task.ts";
import { workerArgv } from "../../kernel/task-options.ts";
import { startsWords, whenFrom } from "../../kernel/when.ts";
import { liveOfTask } from "../../plugins/herdr/agents.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { resolveFolder } from "./task-show.ts";

export type StartFlags = {
  at?: string; in?: string; here?: boolean; worktree?: boolean;
  branch?: string; space?: string; agent?: string; argv?: string; parent?: string; now?: boolean;
};
export type StartOptions = {
  root: StoreRoot; settings: Json; folder?: string; ref: string;
  flags: StartFlags; now?: number; run: RuntimeRunner;
};
export type StartResult = { ok: true; view: Json; reason: string } | { ok: false; reason: string };

/** start's flags, as the command line carries them. */
export function startFlagsFromArgv(rest: string[]): StartFlags {
  const value = (name: string): string | undefined => {
    const index = rest.indexOf(name);
    return index >= 0 ? rest[index + 1] : undefined;
  };
  const flags: StartFlags = {
    here: rest.includes("--here"), worktree: rest.includes("--worktree"), now: rest.includes("--now"),
  };
  for (const [name, flag] of [["--at", "at"], ["--in", "in"], ["--branch", "branch"], ["--space", "space"],
    ["--agent", "agent"], ["--argv", "argv"], ["--parent", "parent"]] as const) {
    const given = value(name);
    if (given !== undefined) flags[flag] = given;
  }
  return flags;
}

/** A start that schedules: the moment, the plan it will run, and the task as it now stands. */
export async function startTask(options: StartOptions): Promise<StartResult> {
  const { flags } = options;
  const now = options.now ?? Date.now();
  if (flags.branch !== undefined) return { ok: false, reason: "--branch names a task's branch" };
  if (flags.argv !== undefined) return { ok: false, reason: "--argv is a command line the vendored command builds" };
  if (flags.at === undefined && flags.in === undefined) {
    return { ok: false, reason: "starting an agent is the vendored command's" };
  }
  // The command line refuses both at once before the task layer runs; so does this, by leaving it.
  if (flags.at !== undefined && flags.in !== undefined) {
    return { ok: false, reason: "--at and --in together are the command line's refusal" };
  }

  const loc = locate(options.root, resolveFolder(options.root, options.folder, options.ref));
  const read = openStore(options.root, loc, false);
  let task: Json;
  let key: string;
  let since: number | undefined;
  let queue: Json;
  try {
    task = read.find(options.ref);
    key = read.key(task);
    since = task.created_at;
    queue = task.queue ?? {};
  } finally {
    read.close(false);
  }

  // An agent already at work on it is the vendored command's refusal to word.
  const live = await liveOfTask(options.run, key, since);
  if (live.agents.length > 0 || live.helpers.length > 0) {
    return { ok: false, reason: "an agent is at work on it" };
  }

  const store = openStore(options.root, loc);
  let committed = false;
  try {
    const current = store.find(options.ref);
    if (!["todo", "running", "ready"].includes(current.state)) {
      throw new Error(`${store.ref(current)} is ${current.state}; only todo, running or ready tasks can start.`);
    }
    // The moment, before anything is written: a bad time is refused on a list nothing changed.
    const at = whenFrom({ ...(flags.at === undefined ? {} : { at: flags.at }), ...(flags.in === undefined ? {} : { within: flags.in }), now });

    const space = flags.space ? bare(flags.space) : (queue.space || current.space || null);
    if (!space) return { ok: false, reason: "which Space it starts in is the vendored command's" };

    const layers = { settings: options.settings, folder: loc.folder, space };
    const worktrees = loc.kind === "repo" && settingsFor(settingsLayers(layers)).tasks?.worktrees !== false;
    if (flags.here) current.mode = "here";
    else if (flags.worktree && worktrees) current.mode = "worktree";

    const argv = flags.agent
      ? workerArgv({ ...layers, task: current, agent: flags.agent })
      : (Array.isArray(queue.argv) && queue.argv.length > 0 ? queue.argv.map(String) : workerArgv({ ...layers, task: current }));
    const plan = { argv, space, parent: flags.parent ?? queue.parent ?? null };

    if (current.state !== "todo") {
      throw new Error(`${store.ref(current)} has already started; only a todo task can be scheduled.`);
    }
    current.scheduled_for = at;
    current.queue = plan;
    delete current.queued_at;
    delete current.held;
    store.dirty = true;

    const view = viewTask({
      identity: { key: store.key(current), prefix: store.prefix, ref: store.ref(current), folder: loc.folder },
      task: current, agents: [], running: [], known: false, now, mutable: false,
    });
    committed = true;
    return { ok: true, view, reason: startsWords(at, now) };
  } finally {
    store.close(committed);
  }
}
