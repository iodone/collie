// Where a task works: the folder itself, or a git worktree of its own on its own branch.
//
// The adapter runs git; which branch a task gets, and whether that name is one git allows, is the
// task layer's rule and lives here beside the git calls that check it.

import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { settingsFor, settingsLayers } from "../../kernel/settings.ts";
import type { Json } from "../runtime/runner.ts";

export const BRANCH_PATTERN = "task/{n}-{slug}";

export type GitResult = { ok: boolean; out: string; err: string; timedOut?: boolean };
/** git in a folder; `quick` may reach the network and gives up instead of hanging. */
export type GitRunner = (cwd: string, args: string[], options?: { quick?: boolean; timeout?: number }) => GitResult;

/** git as the task layer runs it: no editor, no password prompt, and a moment's patience. */
export const git: GitRunner = (cwd, args, options = {}) => {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes",
  };
  try {
    const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe", env,
      timeout: options.timeout ?? 15_000,
      killSignal: "SIGKILL",
    });
    const out = new TextDecoder().decode(result.stdout).trim();
    const err = new TextDecoder().decode(result.stderr).trim();
    if (result.exitCode === 0) return { ok: true, out, err };
    // A call that did not answer in time is not a failure to report.
    if (result.exitCode === null) return { ok: false, out, err: err || "timed out", timedOut: true };
    return { ok: false, out, err };
  } catch {
    return { ok: false, out: "", err: "timed out", timedOut: true };
  }
};

/** Why a Branch names pattern can't be used, or null. */
export function branchPatternProblem(pattern: unknown): string | null {
  const p = String(pattern ?? "").trim();
  if (!p) return null;
  if (!p.includes("{n}") && !p.includes("{key}")) return "Put {n} or {key} in it, so each task's branch is its own.";
  if (/\{(?!(?:n|key|slug)\})[^}]*\}/.test(p)) return "Only {n}, {key} and {slug} can be filled in.";
  const sample = p.replaceAll("{n}", "4").replaceAll("{key}", "ABC-4").replaceAll("{slug}", "fix-login");
  if (sample.startsWith("-") || sample.startsWith("/") || sample.endsWith("/") || sample.endsWith(".") || sample.endsWith(".lock")
    || /[\s~^:?*\[\\]|\.\.|@\{|\/\/|\/\./.test(sample)) {
    return "That isn't a name git allows for a branch.";
  }
  return null;
}

/** Why `name` can't be a branch (git check-ref-format's rules), or null. */
export function branchProblem(run: GitRunner, main: string, name: string): string | null {
  if (!name || name.startsWith("-") || !run(main, ["check-ref-format", "--branch", name]).ok) {
    return `${JSON.stringify(name).replaceAll('"', "'")} isn't a valid branch name.`;
  }
  return null;
}

/** A task's branch: its own, else its folder's pattern, else task/{n}-{slug}. */
export function branchFor(input: {
  run: GitRunner; main: string; task: Json; ref: string; settings: Json; space?: string | null;
}): string {
  const { task } = input;
  if (task.branch) return String(task.branch);
  const words = String(task.title ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "task";
  const layers = { settings: input.settings, folder: input.main, ...(input.space ? { space: input.space } : {}) };
  let pattern = String(settingsFor(settingsLayers(layers)).tasks?.branch ?? "").trim();
  if (!pattern || branchPatternProblem(pattern)) pattern = BRANCH_PATTERN;
  const filled = (p: string): string => p.replaceAll("{n}", String(task.id)).replaceAll("{key}", input.ref).replaceAll("{slug}", words);
  const name = filled(pattern);
  return branchProblem(input.run, input.main, name) ? filled(BRANCH_PATTERN) : name;
}

export const remoteOf = (run: GitRunner, main: string): string => {
  const names = run(main, ["remote"]).out.split(/\s+/).filter(Boolean);
  return names.includes("origin") ? "origin" : (names[0] ?? "origin");
};

/** The folder's base: the branch checked out in it (else its commit). */
export const currentBase = (run: GitRunner, main: string): string => {
  const symbolic = run(main, ["symbolic-ref", "--short", "HEAD"]);
  return symbolic.ok ? symbolic.out : run(main, ["rev-parse", "HEAD"]).out;
};

/** A task's own base branch, ready to branch from: the local branch, else the remote's (fetched; a
 *  local branch is made to track it). Fails when neither has it. */
export function baseRef(run: GitRunner, main: string, base: string): string {
  if (!/^[\w./@+-]+$/.test(base) || base.startsWith("-")) throw new Error(`${JSON.stringify(base).replaceAll('"', "'")} isn't a branch name.`);
  if (run(main, ["show-ref", "--verify", "--quiet", `refs/heads/${base}`]).ok) return base;
  const names = run(main, ["remote"]).out.split(/\s+/).filter(Boolean);
  const remote = remoteOf(run, main);
  if (names.includes(remote)) {
    run(main, ["fetch", remote, base]);
    if (run(main, ["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${base}`]).ok) {
      const made = run(main, ["branch", "--track", base, `${remote}/${base}`]);
      if (!made.ok) throw new Error(made.err || `Couldn't make a local ${base}.`);
      return base;
    }
    throw new Error(`There is no branch ${base} here or on ${remote}.`);
  }
  throw new Error(`There is no branch ${base} here.`);
}

/** Where a new worktree on `base` starts: the base fetched from the remote first, so a task
 *  branches from the latest; the local branch when it has work of its own or the fetch failed. */
export function freshStart(run: GitRunner, main: string, base: string): string {
  const remote = remoteOf(run, main);
  if (!run(main, ["remote"]).out.split(/\s+/).includes(remote) || !run(main, ["show-ref", "--verify", "--quiet", `refs/heads/${base}`]).ok) {
    return base;
  }
  run(main, ["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`], { quick: true, timeout: 15_000 });
  const theirs = `refs/remotes/${remote}/${base}`;
  if (run(main, ["show-ref", "--verify", "--quiet", theirs]).ok && run(main, ["merge-base", "--is-ancestor", `refs/heads/${base}`, theirs]).ok) {
    return `${remote}/${base}`;
  }
  return base;
}

/** Who has branch `name` already: another task here, this repo, or its remote (asked now when it
 *  answers within seconds, else as git last fetched it). Null: it's free. */
export function branchTaken(input: {
  run: GitRunner; main: string; name: string; task: Json; tasks: Json[]; refOf: (task: Json) => string;
}): string | null {
  const { run, main, name } = input;
  for (const other of input.tasks) {
    if (other !== input.task && other.branch === name) return `${input.refOf(other)} already uses it`;
  }
  if (run(main, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]).ok) return "a branch by that name is already here";
  const remote = remoteOf(run, main);
  if (run(main, ["remote"]).out.split(/\s+/).includes(remote)) {
    const listed = run(main, ["ls-remote", "--heads", remote, `refs/heads/${name}`], { quick: true, timeout: 10_000 });
    const known = run(main, ["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${name}`]).ok;
    if ((listed.ok && listed.out) || (!listed.ok && known)) return `${remote} already has a branch by that name`;
  }
  return null;
}

/** --base: the branch a worktree task branches from and compares its delivery against. Without it
 *  a new task takes its space's base branch (captured when added, so a later change only touches
 *  new tasks); unset, the folder's current branch, kept unmarked. "" goes back to the folder's. */
export function setBase(input: {
  run: GitRunner; main: string; task: Json; ref: string; base?: string; spaceBase?: string; isNew?: boolean;
}): void {
  const { task, run, main } = input;
  if (input.base === undefined) {
    const own = input.isNew && task.mode === "worktree" ? (input.spaceBase ?? "").trim() : "";
    if (own && own !== currentBase(run, main)) {
      try {
        baseRef(run, main, own);
      } catch (error) {
        throw new Error(`This space's base branch is ${own} (Collie settings > Tasks > Base branch), but: `
          + `${error instanceof Error ? error.message : String(error)} Change the setting, or pass --base.`);
      }
      task.base = own;
      task.base_set = true;
      task.base_by = "space";
    }
    return;
  }
  delete task.base_by;
  const base = input.base.trim();
  if (task.worktree) throw new Error(`${input.ref} already has its worktree from ${task.base}; its base can't change now.`);
  if (!base) { delete task.base; delete task.base_set; return; }
  if (task.mode !== "worktree") throw new Error("--base is for tasks in a worktree; this one works in the folder itself.");
  baseRef(run, main, base);
  if (base === currentBase(run, main)) { delete task.base; delete task.base_set; }
  else { task.base = base; task.base_set = true; }
}

/** --branch: the task's exact branch name instead of its folder's pattern. Checked as git does,
 *  and refused when that branch exists already (here, on the remote, or another task's): never a
 *  silent suffix. "" goes back to the pattern. */
export function setBranch(input: {
  run: GitRunner; main: string; task: Json; ref: string; name: string; tasks: Json[]; refOf: (task: Json) => string;
}): void {
  const { task } = input;
  const name = input.name.trim();
  if (task.worktree) {
    if (name === task.branch) return;
    throw new Error(`${input.ref} already has its worktree on ${task.branch}; its branch can't change now.`);
  }
  if (!name) { delete task.branch; return; }
  if (task.mode !== "worktree") throw new Error("--branch is for tasks in a worktree; this one works in the folder itself.");
  if (name === task.branch) return;
  const problem = branchProblem(input.run, input.main, name);
  if (problem) throw new Error(problem);
  const taken = branchTaken({ ...input, name });
  if (taken) throw new Error(`Branch ${name}: ${taken}. Pick another name.`);
  task.branch = name;
}

/** The folder a task works in, making its worktree when it has none; the task records where. */
export function folderFor(input: {
  run: GitRunner; task: Json; main: string; kind: "repo" | "folder"; ref: string;
  settings: Json; space?: string | null; worktreesRoot: string;
}): string {
  const { task, main, run } = input;
  if (task.mode !== "worktree") return main;
  if (task.worktree && existsSync(String(task.worktree))) return String(task.worktree);
  if (input.kind !== "repo") throw new Error("Worktrees need a git repo. Use --here.");

  const branch = branchFor({ run, main, task, ref: input.ref, settings: input.settings, space: input.space });
  const path = join(input.worktreesRoot, basename(main), branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, ""));
  const own = task.base_set ? task.base : null;
  const base = own ? baseRef(run, main, String(own)) : currentBase(run, main);
  const exists = run(main, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
  mkdirSync(dirname(path), { recursive: true });
  const branchy = run(main, ["show-ref", "--verify", "--quiet", `refs/heads/${base}`]).ok;
  const add = exists
    ? ["worktree", "add", path, branch]
    : ["worktree", "add", "--no-track", "-b", branch, path, branchy ? freshStart(run, main, base) : (own ?? "HEAD")];
  const added = run(main, add);
  if (!added.ok) throw new Error(added.err || "git worktree add failed");
  // The commit the branch starts from anchors delivery evidence.
  task.worktree = path;
  task.branch = branch;
  task.base = task.base || base;
  task.start = exists ? task.start : run(path, ["rev-parse", "HEAD"]).out;
  return path;
}
