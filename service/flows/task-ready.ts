// `ready`: a running task's driver delivers its summary, details and proof.
//
// The delivery is written only after everything that could refuse it is checked: the words, the
// task's state, its worktree, and its proof. A ready sent from inside one of the task's own agent
// terminals refreshes that agent's session first, so the delivery is recorded against it.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { viewTask } from "../../kernel/task.ts";
import { liveOfTask } from "../../plugins/herdr/agents.ts";
import { refreshSessions } from "../../plugins/herdr/sessions.ts";
import { findProof } from "../../kernel/task-proof.ts";
import { readyTurns, SUMMARY_MAX } from "../../kernel/task-status.ts";
import { artifactsOf } from "../../plugins/task/artifacts.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, readList, storePath, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { resolveFolder } from "./task-show.ts";
import { retagTabs, type Window } from "../../plugins/herdr/tabs.ts";
import { logReader } from "../../plugins/agent/words.ts";

export type ReadyFlags = { summary?: string; details?: string; proof?: string; agentsMd?: string; verdict?: string };
export type ReadyOptions = {
  /** Herdr's window, as far as renaming a tab goes; this machine's when it is not given. */
  window?: Window;
  /** The terminal that sent this, and the home whose session files are read. */
  me?: string; home?: string;
  root: StoreRoot; settings: Json; folder?: string; ref: string; flags: ReadyFlags;
  artifactsDir?: string; now?: number; run: RuntimeRunner;
};
export type ReadyResult = { ok: true; view: Json } | { ok: false; reason: string };

const git = (cwd: string, ...args: string[]): { ok: boolean; out: string } => {
  try { return { ok: true, out: execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, killSignal: "SIGKILL" }).trim() }; }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT") {
      throw new Error(`git ${args[0] ?? ""} in ${cwd} timed out after 10000ms`);
    }
    return { ok: false, out: "" };
  }
};

export async function readyTask(options: ReadyOptions): Promise<ReadyResult> {
  const { flags } = options;
  const verdict = flags.verdict ? String(flags.verdict) : null;
  if (verdict !== null && verdict !== "pass" && verdict !== "fail") {
    throw new Error("ready --verdict takes pass or fail");
  }
  // Refused before anything changes.
  const said = String(flags.summary ?? "").split(/\s+/).filter(Boolean).join(" ");
  if (said.length > SUMMARY_MAX) {
    throw new Error(`That summary is ${said.length} characters: write a shorter one, ${SUMMARY_MAX} at most, in plain words on `
      + "what the person now sees or can do (no file names, flags or jargon). Put the detail in --details \"…\" "
      + "(a few short bullets in plain words, folded in the Accept card) or in your proof, then run ready again.");
  }
  if (!said) throw new Error("ready needs --summary: say what this delivery achieved.");
  const details = String(flags.details ?? "").trim();
  if (!details) throw new Error("ready needs --details: record how the work was done and checked.");

  const loc = locate(options.root, resolveFolder(options.root, options.folder, options.ref));
  const data = readList(options.root, storePath(options.root, loc.folder).slug);

  const now = options.now ?? Date.now();
  const store = openStore(options.root, loc);
  let committed = false;
  try {
    const task = store.find(options.ref);
    if (task.state !== "running") {
      throw new Error(`${store.ref(task)} is ${task.state}; only a running task can become ready.`);
    }
    // A ready sent from inside one of its own agents' terminals refreshes that agent's session first.
    const me = options.me ?? process.env.HC_TERMINAL_ID;
    if (me && (task.agents ?? []).some((agent: Json) => agent.address === me)) {
      const { agents } = await liveOfTask(options.run, store.key(task), task.created_at);
      await refreshSessions({
        store, task, run: options.run, home: options.home ?? process.env.HOME ?? "",
        live: agents.filter((agent: Json) => agent.address === me),
      });
    }
    const worktree = task.mode === "worktree" ? task.worktree : null;
    if (worktree && existsSync(worktree)) {
      if (git(worktree, "status", "--porcelain", "--untracked-files=no").out) {
        throw new Error(`${worktree} has uncommitted changes. Commit them, then run ready again.`);
      }
    }
    const proof = findProof(artifactsOf(options.root, store.loc.folder, options.artifactsDir), store.ref(task), flags.proof);
    if (!proof) {
      throw new Error("ready needs verifiable proof: publish a proof artifact, then pass --proof <its id>.");
    }
    // The turn each agent is on once the one it said ready in has ended.
    const { agents } = await liveOfTask(options.run, store.key(task), task.created_at);

    if (worktree && existsSync(worktree)) task.head = git(worktree, "rev-parse", "HEAD").out;
    task.summary = said;
    task.details = details || null;
    task.proof = proof;
    if (verdict) task.verdict = verdict; else delete task.verdict;
    const note = String(flags.agentsMd ?? "").split(/\s+/).filter(Boolean).join(" ");
    if (note) task.agents_md = note.slice(0, 300);
    for (const key of ["attention", "retry", "back"]) delete task[key];
    task.progress = null;
    task.state = "ready";
    task.ready_at = now;
    task.done_at = null;
    task.done_by = null;
    task.ready_turns = readyTurns(agents);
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
