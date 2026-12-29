// `release`, `accept` and `done`: closing a task's agents, and finalizing it.
//
// Finalizing is preflight, then release, then worktree removal, then the facts — in that order,
// and a dirty worktree is never silently dropped. A task with no worktree needs no git at all.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { viewTask } from "../../kernel/task.ts";
import { liveOfTask } from "../../plugins/herdr/agents.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, readList, storePath, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { resolveFolder } from "./task-show.ts";
import { retagTabs, type Window } from "../../plugins/herdr/tabs.ts";
import { logReader } from "../../plugins/agent/words.ts";

export type CompleteOptions = {
  /** Herdr's window, as far as renaming a tab goes; this machine's when it is not given. */
  window?: Window;
  root: StoreRoot; folder?: string; ref: string;
  kind: "accept" | "done"; doneBy: string;
  now?: number; run: RuntimeRunner;
};
export type ReleaseOptions = { root: StoreRoot; folder?: string; ref: string; run: RuntimeRunner };
export type CompleteResult = { ok: true; view: Json } | { ok: false; reason: string };

const git = (cwd: string, ...args: string[]): { ok: boolean; out: string; err: string } => {
  try {
    return { ok: true, out: execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, killSignal: "SIGKILL" }).trim(), err: "" };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT") {
      return { ok: false, out: "", err: `git ${args[0] ?? ""} in ${cwd} timed out after 10000ms` };
    }
    const err = error && typeof error === "object" && "stderr" in error ? String(error.stderr ?? "").trim() : "";
    return { ok: false, out: "", err };
  }
};

/** A worktree with uncommitted or untracked files stops the completion; it is never dropped. */
function checkWorktree(path: string | null): void {
  if (!path || !existsSync(path)) return;
  const status = git(path, "status", "--porcelain");
  if (!status.ok) throw new Error(`Can't inspect ${path} before completion: ${status.err}`);
  if (status.out.trim()) {
    throw new Error(`${path} has uncommitted or untracked files. Keep the Task active until they are committed or removed.`);
  }
}

/** Closes the task's helper and agent terminals, helpers first; returns the addresses it closed. */
async function releaseAgents(input: { key: string; since?: number; run: RuntimeRunner }): Promise<string[]> {
  const { agents, helpers } = await liveOfTask(input.run, input.key, input.since);
  const released: string[] = [];
  for (const terminal of [...helpers, ...agents]) {
    await input.run("hc", ["kill", String(terminal.address)]);
    released.push(String(terminal.address));
  }
  return released;
}

/** Closes a task's terminals without changing its execution facts. */
export async function releaseTask(options: ReleaseOptions): Promise<{ ref: string; released: string[] }> {
  const loc = locate(options.root, resolveFolder(options.root, options.folder, options.ref));
  const store = openStore(options.root, loc, false);
  try {
    const task = store.find(options.ref);
    const released = await releaseAgents({ key: store.key(task), since: task.created_at, run: options.run });
    return { ref: store.ref(task), released };
  } finally {
    store.close(false);
  }
}

/** Finalizes a task: preflight, release, a clean worktree removal, then the facts. */
export async function completeTask(options: CompleteOptions): Promise<CompleteResult> {
  const loc = locate(options.root, resolveFolder(options.root, options.folder, options.ref));
  const data = readList(options.root, storePath(options.root, loc.folder).slug);

  const now = options.now ?? Date.now();
  const store = openStore(options.root, loc);
  let committed = false;
  try {
    const task = store.find(options.ref);
    if (options.kind === "accept" && task.state !== "ready") {
      throw new Error(`${store.ref(task)} is ${task.state}; only a ready task can be accepted.`);
    }
    if (options.kind === "done" && task.state === "done") throw new Error(`${store.ref(task)} is already done.`);

    checkWorktree(task.worktree ?? null);
    await releaseAgents({ key: store.key(task), since: task.created_at, run: options.run });
    checkWorktree(task.worktree ?? null);
    if (task.worktree && existsSync(task.worktree)) {
      const removed = git(store.loc.folder, "worktree", "remove", task.worktree);
      if (!removed.ok) throw new Error(`Can't remove completed Task worktree ${task.worktree}: ${removed.err}`);
    }

    task.state = "done";
    task.done_at = now;
    task.done_by = options.doneBy;
    task.progress = null;
    for (const key of ["queue", "queued_at", "scheduled_for", "held", "ready_turns", "attention", "retry", "back"]) delete task[key];
    store.dirty = true;

    const view = viewTask({
      identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: store.loc.folder },
      task, running: [], known: false, now, mutable: false,
      read: logReader({ task, now, home: process.env.HOME ?? "" }),
    });
    committed = true;
    return { ok: true, view };
  } finally {
    store.close(committed);
    // A list that just got its prefix says so on its running tasks' tabs.
    if (committed && store.newPrefix) await retagTabs({ store, run: options.run, ...(options.window ? { window: options.window } : {}) });
  }
}
