// `start`: what a start decides, and the first agent it launches.
//
// Answered here: a start that schedules (the moment and the plan it will run), and a start that
// launches a task's first agent (`--now` on a todo task that needs no worktree). Everything else —
// an agent already at work, resuming or restarting, a branch, an argv of its own, a worktree to
// create, a Space to work out, whether it has to wait — goes back to the vendored command, decided
// before the list is opened for writing.

import { brief, handoff } from "../../kernel/task-brief.ts";
import { bare, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { fit } from "../../kernel/task-status.ts";
import { viewTask } from "../../kernel/task.ts";
import { workerArgv } from "../../kernel/task-options.ts";
import { startsWords, whenFrom } from "../../kernel/when.ts";
import { agentRunning, detail, liveOfTask } from "../../plugins/herdr/agents.ts";
import { launchAgent, parentFor, roleInstructions, sessionArgv as resumeArgv, track, type LaunchMachine } from "../../plugins/herdr/launch.ts";
import { folderFor, git } from "../../plugins/task/worktree.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { resolveFolder } from "./task-show.ts";
import { waitReason } from "./task-wait.ts";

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
  if (flags.branch !== undefined) return decline("--branch names a task's branch");
  if (flags.argv !== undefined) return decline("--argv is a command line the vendored command builds");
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
  if (existing.some(agentRunning)) return decline("an agent is at work on it");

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

    const space = flags.space ? bare(flags.space) : (queue.space || current.space || null);
    if (!space) return decline("which Space it starts in is the vendored command's");

    const layers = { settings: options.settings, folder: loc.folder, space };
    const worktrees = loc.kind === "repo" && settingsFor(settingsLayers(layers)).tasks?.worktrees !== false;
    let argv = flags.agent
      ? workerArgv({ ...layers, task: current, agent: flags.agent })
      : (Array.isArray(queue.argv) && queue.argv.length > 0 ? queue.argv.map(String) : workerArgv({ ...layers, task: current }));
    const parent = flags.parent ?? queue.parent ?? null;

    if (scheduling) {
      if (flags.here) current.mode = "here";
      else if (flags.worktree && worktrees) current.mode = "worktree";
      if (current.state !== "todo") {
        throw new Error(`${store.ref(current)} has already started; only a todo task can be scheduled.`);
      }
      current.scheduled_for = at;
      current.queue = { argv, space, parent };
      delete current.queued_at;
      delete current.held;
      store.dirty = true;
      const view = viewTask({
        identity: { key: store.key(current), prefix: store.prefix, ref: store.ref(current), folder: loc.folder },
        task: current, agents: [], running: [], known: false, now, mutable: false,
      });
      committed = true;
      return { ok: true, view, reason: startsWords(at!, now) };
    }

    // A todo task that did not say --now waits when something it depends on, or its list's
    // concurrency, holds it; whether the machine itself has room is the vendored command's.
    if (current.state === "todo" && !flags.now) {
      let reason: string | null;
      try {
        reason = await waitReason({ root: options.root, settings: options.settings, store, task: current, now, run: options.run });
      } catch (error) {
        return decline(error instanceof Error ? error.message : String(error));
      }
      if (!reason) return decline("whether it can start now is the vendored command's");
      current.queued_at = now;
      delete current.scheduled_for;
      current.queue = { argv, space, parent };
      store.dirty = true;
      const view = viewTask({
        identity: { key: store.key(current), prefix: store.prefix, ref: store.ref(current), folder: loc.folder },
        task: current, agents: [], running: [], known: false, now, mutable: false,
      });
      committed = true;
      return { ok: true, view, reason };
    }

    // A launch: a todo task that says --now, or one already running (or ready) that starts again.
    const again = current.state === "running" || current.state === "ready";
    if (!again && (!flags.now || current.state !== "todo")) return decline("whether it can start now is the vendored command's");
    const cwd = folderFor({
      run: git, task: current, main: loc.folder, kind: loc.kind, ref: store.ref(current),
      settings: options.settings, space, worktreesRoot: options.worktreesRoot,
    });

    let agent;
    let resumed = false;
    let message: string | null;
    if (again) {
      argv = flags.agent ? againArgv(current, flags.agent, layers) : argv;
      if (current.archived !== undefined && current.archived !== null) {
        delete current.archived;
        current.unarchived = now;
        store.dirty = true;
      }
      // A ready task goes back to work: its next delivery needs a new ready call.
      if (current.state === "ready") {
        current.state = "running";
        current.started_at = now;
        current.ready_at = null;
        current.done_at = null;
        current.done_by = null;
        current.summary = null;
        current.details = null;
        current.proof = null;
        delete current.ready_turns;
        current.back = { at: now, why: "rework" };
        current.progress = { text: fit("Working again"), at: now, set: now, by: "herdr" };
        store.dirty = true;
      }
      const prev = current.agents?.length ? current.agents.at(-1) : null;
      const keep = Boolean(prev?.argv) && (current.pick_at || 0) <= (prev?.at || 0);
      if (!flags.agent && keep) argv = prev.argv;
      const same = Boolean(prev) && argv[0].split("/").at(-1) === prev.agent && !prev.resume_failed;
      const resume = same && prev.session ? resumeArgv(argv, prev.session) : null;
      const handoffText = handoff({
        settings: options.settings, folder: loc.folder, ref: store.ref(current), task: current, prev, argv,
        instructions: roleInstructions(options.templates), browserLine: options.browserLine ?? "",
      });
      resumed = Boolean(resume);
      message = resume ? null : handoffText;
      const resolved = await parentFor(options.run, parent ?? prev?.parent, space);
      try {
        agent = await launchAgent({
          run: options.run, machine: options.machine, key: store.key(current), ref: store.ref(current),
          space, argv, cwd, message, parent: resolved, resume, now,
        });
      } catch (error) {
        current.attention = fit(`Agent launch failed: ${error instanceof Error ? error.message : String(error)}`);
        store.dirty = true;
        throw error;
      }
    } else {
      const resolved = await parentFor(options.run, parent, space);
      current.state = "running";
      current.started_at = now;
      current.ready_at = null;
      current.done_at = null;
      current.done_by = null;
      for (const field of ["queue", "queued_at", "attention", "held", "scheduled_for", "ready_turns"]) delete current[field];
      if (current.mode === "worktree" && !current.worktree && !worktrees) current.mode = "here";
      message = brief({
        settings: options.settings, folder: loc.folder, space, ref: store.ref(current), task: current, argv,
        instructions: roleInstructions(options.templates), browserLine: options.browserLine ?? "",
      });
      try {
        agent = await launchAgent({
          run: options.run, machine: options.machine, key: store.key(current), ref: store.ref(current),
          space, argv, cwd, message, parent: resolved, now,
        });
      } catch (error) {
        // The vendored command says so and re-raises; nothing is written on the way out.
        current.attention = fit(`Agent launch failed: ${error instanceof Error ? error.message : String(error)}`);
        store.dirty = true;
        throw error;
      }
    }
    current.agents.push(agent);
    current.space = bare(space);
    delete current.tab;
    store.dirty = true;
    track({ python: options.machine.python, entry: options.machine.entry, id: current.id, address: agent.address, folder: loc.folder });

    // start answers with the task as it stands, not with a poll of the agent it just started: the
    // vendored command builds this view without its live terminals.
    const view = viewTask({
      identity: { key: store.key(current), prefix: store.prefix, ref: store.ref(current), folder: loc.folder },
      task: current, agents: [], running: [], known: false, now, mutable: false,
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
