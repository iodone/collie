// `start`: what a start decides, and the first agent it launches.
//
// Answered here: a start that schedules (the moment and the plan it will run), and a start that
// launches a task's first agent (`--now` on a todo task that needs no worktree). Everything else —
// an agent already at work, resuming or restarting, a branch, an argv of its own, a worktree to
// create, a Space to work out, whether it has to wait — goes back to the vendored command, decided
// before the list is opened for writing.

import { brief } from "../../kernel/task-brief.ts";
import { bare, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { fit } from "../../kernel/task-status.ts";
import { viewTask } from "../../kernel/task.ts";
import { agentArgvFrom, workerArgv } from "../../kernel/task-options.ts";
import { startsWords, whenFrom } from "../../kernel/when.ts";
import { agentRunning, detail, liveOfTask } from "../../plugins/herdr/agents.ts";
import { launchAgent, parentFor, roleInstructions, type LaunchMachine } from "../../plugins/herdr/launch.ts";
import { folderFor, git, setBranch } from "../../plugins/task/worktree.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { resolveFolder } from "./task-show.ts";
import { beginTask, startAgain } from "./task-again.ts";
import { waitReason } from "./task-wait.ts";
import { defaultSpace } from "../../plugins/herdr/space.ts";
import { machineHold } from "../../plugins/machine/sample.ts";
import { logReader } from "../../plugins/agent/words.ts";

export type StartFlags = {
  at?: string; in?: string; here?: boolean; worktree?: boolean;
  branch?: string; space?: string; agent?: string; argv?: string; parent?: string; now?: boolean;
};
export type StartOptions = {
  root: StoreRoot; settings: Json; folder?: string; ref: string; flags: StartFlags;
  now?: number; run: RuntimeRunner;
  /** Where the role templates live, and what this machine says about a launch. */
  templates: string; machine: LaunchMachine;
  /** Where a task's worktree is made. */
  worktreesRoot: string;
  /** Why new tasks wait on this machine now, or null; the machine's own answer when it is not given. */
  machineHold?: (() => string | null) | null;
  /** The task's browser line in a brief, when it has one. */
  browserLine?: string;
};
export type StartResult =
  | { ok: true; view: Json; reason?: string; started?: { terminal: string; space: string; parent: string | null; resumed: boolean } }
  | { ok: false; reason: string };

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

/** A start: its moment and plan when it schedules, its agent when it launches one. */
export async function startTask(options: StartOptions): Promise<StartResult> {
  const { flags } = options;
  const now = options.now ?? Date.now();
  const decline = (reason: string): StartResult => ({ ok: false, reason });
  // The command line refuses both at once before the task layer runs; so does this, by leaving it.
  if (flags.at !== undefined && flags.in !== undefined) return decline("--at and --in together are the command line's refusal");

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

  // An agent at work on it is the vendored command's refusal to word; the others it ends once the
  // new agent has started.
  const listed = await liveOfTask(options.run, key, since);
  const existing: Json[] = [];
  for (const agent of listed.agents) existing.push(await detail(options.run, agent));
  const atWorkNow = existing.filter(agentRunning);
  if (atWorkNow.length > 0) {
    throw new Error(`${read.ref(task)} is already running (${atWorkNow[0].address}). Use switch to replace it.`);
  }

  const store = openStore(options.root, loc);
  let committed = false;
  let ending: string[] = [];
  try {
    const current = store.find(options.ref);
    if (!["todo", "running", "ready"].includes(current.state)) {
      throw new Error(`${store.ref(current)} is ${current.state}; only todo, running or ready tasks can start.`);
    }
    const scheduling = flags.at !== undefined || flags.in !== undefined;
    // The moment, before anything is written: a bad time is refused on a list nothing changed.
    const at = scheduling
      ? whenFrom({ ...(flags.at === undefined ? {} : { at: flags.at }), ...(flags.in === undefined ? {} : { within: flags.in }), now })
      : null;

    // The command's own, the queue's, the task's, then the caller's: with none of them there is no
    // space to start in, and it says so.
    const space = flags.space ? bare(flags.space) : (queue.space || current.space || await defaultSpace(options.run));

    const layers = { settings: options.settings, folder: loc.folder, space };
    const worktrees = loc.kind === "repo" && settingsFor(settingsLayers(layers)).tasks?.worktrees !== false;
    // How it works, then the branch it works on: both before anything is planned.
    if (flags.here) current.mode = "here";
    else if (flags.worktree && worktrees) current.mode = "worktree";
    if (flags.branch !== undefined) {
      setBranch({
        run: git, main: loc.folder, task: current, ref: store.ref(current), name: flags.branch,
        tasks: store.data.tasks, refOf: (task: Json) => store.ref(task),
      });
    }
    let argv = flags.argv !== undefined
      ? agentArgvFrom(flags.argv)
      : flags.agent
        ? workerArgv({ ...layers, task: current, agent: flags.agent })
        : (Array.isArray(queue.argv) && queue.argv.length > 0 ? queue.argv.map(String) : workerArgv({ ...layers, task: current }));
    const parent = flags.parent ?? queue.parent ?? null;
    const plan = { argv, space, parent, ...(flags.argv !== undefined ? { custom: true } : {}) };

    if (scheduling) {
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
        task: current, running: [], known: false, now, mutable: false,
        read: logReader({ task: current, now, home: process.env.HOME ?? "" }),
      });
      committed = true;
      return { ok: true, view, reason: startsWords(at!, now) };
    }

    // A todo task that did not say --now waits when something it depends on, or its list's
    // concurrency, holds it, and then when the machine itself has no room.
    if (current.state === "todo" && !flags.now) {
      let reason: string | null;
      try {
        reason = await waitReason({ root: options.root, settings: options.settings, store, task: current, now, run: options.run });
      } catch (error) {
        return decline(error instanceof Error ? error.message : String(error));
      }
      if (!reason) {
        // Nothing in its list holds it: whether the machine has room is the last question, and a
        // caller that did not say is no reason to hand the start to another layer.
        reason = (options.machineHold
          ?? (() => machineHold({ settings: options.settings, home: options.root.home, storeDir: options.root.dir })))();
      }
      if (!reason) {
        // Nothing holds it at all: it starts, below.
      } else {
        current.queued_at = now;
        delete current.scheduled_for;
        current.queue = plan;
        store.dirty = true;
        const view = viewTask({
          identity: { key: store.key(current), prefix: store.prefix, ref: store.ref(current), folder: loc.folder },
          task: current, running: [], known: false, now, mutable: false,
          read: logReader({ task: current, now, home: process.env.HOME ?? "" }),
        });
        committed = true;
        return { ok: true, view, reason };
      }
    }

    // A launch: a todo task nothing holds, or one already running (or ready) that starts again.
    const again = current.state === "running" || current.state === "ready";
    if (!again && current.state !== "todo") return decline("only a todo, running or ready task can start");
    const cwd = folderFor({
      run: git, task: current, main: loc.folder, kind: loc.kind, ref: store.ref(current),
      settings: options.settings, space, worktreesRoot: options.worktreesRoot,
    });

    let agent;
    let resumed = false;
    let message: string | null;
    if (again) {
      const started = await startAgain({
        store, task: current, space, now, run: options.run, settings: options.settings,
        machine: options.machine, templates: options.templates, worktreesRoot: options.worktreesRoot,
        cwd, main: loc.folder, kind: loc.kind,
        ...(flags.agent ? { agent: flags.agent } : {}), parent,
        ...(options.browserLine ? { browserLine: options.browserLine } : {}),
      });
      agent = started.agent;
      resumed = started.resumed;
    } else {
      agent = await beginTask({
        store, task: current, space, argv, now, run: options.run, settings: options.settings,
        machine: options.machine, templates: options.templates, worktreesRoot: options.worktreesRoot,
        cwd, main: loc.folder, kind: loc.kind, parent,
        ...(options.browserLine ? { browserLine: options.browserLine } : {}),
      });
    }

    // start answers with the task as it stands, not with a poll of the agent it just started: the
    // vendored command builds this view without its live terminals.
    const view = viewTask({
      identity: { key: store.key(current), prefix: store.prefix, ref: store.ref(current), folder: loc.folder },
      task: current, running: [], known: false, now, mutable: false,
      read: logReader({ task: current, now, home: process.env.HOME ?? "" }),
    });
    ending = existing.filter((old) => old.address && old.address !== agent.address).map((old) => String(old.address));
    committed = true;
    return {
      ok: true, view,
      started: { terminal: agent.address, space, parent: agent.parent ?? null, resumed },
    };
  } finally {
    store.close(committed);
    // The new agent took over: the old ones end, terminal and shell and all, once the list is saved.
    for (const address of ending) await options.run("hc", ["kill", address]);
  }
}

/** What an agent that starts again runs: the task's own agent when given, else Settings' pick. */
function againArgv(task: Json, agent: string | undefined, layers: { settings: Json; folder: string; space: string }): string[] {
  return agent ? workerArgv({ ...layers, task, agent }) : workerArgv({ ...layers, task });
}
