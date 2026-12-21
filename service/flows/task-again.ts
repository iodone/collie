// A task that starts again: its last agent's own session when it can, else a handoff.
//
// Shared by `start` (a person or a Decision starting a running or ready task again) and by the
// service's own watch, which starts a fresh agent when a resume never attached.

import { brief, handoff } from "../../kernel/task-brief.ts";
import { fit } from "../../kernel/task-status.ts";
import { workerArgv } from "../../kernel/task-options.ts";
import { bare, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { launchAgent, parentFor, roleInstructions, sessionArgv as resumeArgv, type AgentRecord, type LaunchMachine } from "../../plugins/herdr/launch.ts";
import { folderFor, git } from "../../plugins/task/worktree.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import type { Json, Store } from "../../plugins/task/store.ts";

export type AgainOptions = {
  store: Store; task: Json; space: string; now: number; run: RuntimeRunner;
  settings: Json; machine: LaunchMachine; templates: string; worktreesRoot: string;
  /** Where it works; made when it is not given. */
  cwd?: string; main: string; kind: "repo" | "folder";
  /** start --agent, when one was given; or the command line itself, when one was. */
  agent?: string; argv?: string[]; parent?: string | null; browserLine?: string;
  /** Why a ready task goes back to work. */
  why?: string;
};
export type AgainResult = { agent: AgentRecord; resumed: boolean };

/** Starts an agent for a task that is already running (or ready). */
export async function startAgain(options: AgainOptions): Promise<AgainResult> {
  const { store, task, now, run } = options;
  const layers = { settings: options.settings, folder: options.main, space: options.space };
  const cwd = options.cwd ?? folderFor({
    run: git, task, main: options.main, kind: options.kind, ref: store.ref(task),
    settings: options.settings, space: options.space, worktreesRoot: options.worktreesRoot,
  });

  if (task.archived !== undefined && task.archived !== null) {
    delete task.archived;
    task.unarchived = now;
    store.dirty = true;
  }
  // A ready task goes back to work: its next delivery needs a new ready call.
  if (task.state === "ready") {
    task.state = "running";
    task.started_at = now;
    task.ready_at = null;
    task.done_at = null;
    task.done_by = null;
    task.summary = null;
    task.details = null;
    task.proof = null;
    delete task.verdict;
    delete task.ready_turns;
    task.back = { at: now, why: options.why ?? "rework" };
    task.progress = { text: fit("Working again"), at: now, set: now, by: "herdr" };
    store.dirty = true;
  }

  const prev = task.agents?.length ? task.agents.at(-1) : null;
  // The last agent's argv again, unless the task's agent, model or effort changed since (edit).
  const keep = Boolean(prev?.argv) && (task.pick_at || 0) <= (prev?.at || 0);
  const argv = options.argv
    ?? (options.agent ? workerArgv({ ...layers, task, agent: options.agent }) : (keep ? prev.argv : workerArgv({ ...layers, task })));
  const same = Boolean(prev) && argv[0].split("/").at(-1) === prev.agent && !prev.resume_failed;
  const resume = same && prev.session ? resumeArgv(argv, prev.session) : null;
  const message = resume ? null : handoff({
    settings: options.settings, folder: options.main, ref: store.ref(task), task, prev, argv,
    instructions: roleInstructions(options.templates), browserLine: options.browserLine ?? "",
  });

  // The database has to say "running" before the terminal exists: a reader that finds this Task's
  // agent on a ready Task closes it.
  store.flush();
  const parent = await parentFor(run, options.parent ?? prev?.parent, options.space);
  let agent: AgentRecord;
  try {
    agent = await launchAgent({
      run, machine: options.machine, key: store.key(task), ref: store.ref(task),
      space: options.space, argv, cwd, message, parent, resume, now,
    });
  } catch (error) {
    task.attention = fit(`Agent launch failed: ${error instanceof Error ? error.message : String(error)}`);
    store.dirty = true;
    throw error;
  }
  task.agents.push(agent);
  task.space = bare(options.space);
  delete task.tab;
  store.dirty = true;
  return { agent, resumed: Boolean(resume) };
}

export type BeginOptions = {
  store: Store; task: Json; space: string; argv: string[]; now: number; run: RuntimeRunner;
  settings: Json; machine: LaunchMachine; templates: string; worktreesRoot: string;
  cwd?: string; main: string; kind: "repo" | "folder"; parent?: string | null; browserLine?: string;
};

/** Starts a task's first agent and records its running execution facts. */
export async function beginTask(options: BeginOptions): Promise<AgentRecord> {
  const { store, task, now, run } = options;
  const cwd = options.cwd ?? folderFor({
    run: git, task, main: options.main, kind: options.kind, ref: store.ref(task),
    settings: options.settings, space: options.space, worktreesRoot: options.worktreesRoot,
  });
  task.state = "running";
  task.started_at = now;
  task.ready_at = null;
  task.done_at = null;
  task.done_by = null;
  for (const field of ["queue", "queued_at", "attention", "held", "scheduled_for", "ready_turns"]) delete task[field];
  if (task.mode === "worktree" && !task.worktree
    && !worktreesOn({ settings: options.settings, folder: options.main, space: options.space, kind: options.kind })) {
    task.mode = "here";
  }
  const message = brief({
    settings: options.settings, folder: options.main, space: options.space, ref: store.ref(task), task, argv: options.argv,
    instructions: roleInstructions(options.templates), browserLine: options.browserLine ?? "",
  });
  const parent = await parentFor(run, options.parent ?? null, options.space);
  let agent: AgentRecord;
  try {
    agent = await launchAgent({
      run, machine: options.machine, key: store.key(task), ref: store.ref(task),
      space: options.space, argv: options.argv, cwd, message, parent, now,
    });
  } catch (error) {
    // The task says why the launch failed and the error is re-raised; whether that is saved is
    // the caller's.
    task.attention = fit(`Agent launch failed: ${error instanceof Error ? error.message : String(error)}`);
    store.dirty = true;
    throw error;
  }
  task.agents.push(agent);
  task.space = bare(options.space);
  delete task.tab;
  store.dirty = true;
  return agent;
}

/** Whether the folder's tasks get a worktree each. */
export const worktreesOn = (input: { settings: Json; folder: string; space?: string; kind: "repo" | "folder" }): boolean =>
  input.kind === "repo" && settingsFor(settingsLayers({ settings: input.settings, folder: input.folder, space: input.space })).tasks?.worktrees !== false;
