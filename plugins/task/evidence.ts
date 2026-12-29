// What an Accept card shows: the delivery's words, its proof, its other artifacts, and what git
// says the work is — the commits and the diff a person is about to accept.

import { findProof, type Json } from "../../kernel/task-proof.ts";
import { artifactsOf } from "./artifacts.ts";
import { git as defaultGit, type GitResult, type GitRunner } from "./worktree.ts";
import type { Store, StoreRoot } from "./store.ts";

const FEW = 3;
const FORMAT = "--format=%h%x09%s";

/** git --numstat lines added into files {path: [added, removed]} (binary files count 0). */
function numstat(out: string, files: Map<string, [number, number]>): void {
  for (const line of out.split("\n")) {
    const parts = line.split("\t");
    if (parts.length !== 3) continue;
    const [added, removed, path] = parts;
    const current = files.get(path) ?? [0, 0];
    current[0] += /^\d+$/.test(added) ? Number(added) : 0;
    current[1] += /^\d+$/.test(removed) ? Number(removed) : 0;
    files.set(path, current);
  }
}

/** Other artifacts explicitly bound to this canonical task ref, newest first. */
export function taskArtifacts(input: { root: StoreRoot; folder: string; ref: string; proof?: { id?: string } | null; dir?: string }): { id: string; title: string }[] {
  const ref = input.ref.toUpperCase();
  const skip = input.proof?.id;
  return artifactsOf(input.root, input.folder, input.dir)
    .filter((artifact: Json) => artifact.id && artifact.id !== skip && String(artifact.task ?? "").toUpperCase() === ref)
    .map((artifact: Json) => ({ id: String(artifact.id), title: String(artifact.title || artifact.id) }));
}

/** The evidence block of a task's view. */
export function evidenceOf(input: {
  store: Store; task: Json; root: StoreRoot; artifactsDir?: string; run?: GitRunner;
}): Json {
  const { store, task } = input;
  const run = input.run ?? defaultGit;
  const checked = (cwd: string, args: string[]): GitResult => {
    const result = run(cwd, args);
    if (result.timedOut) throw new Error(`git ${args[0] ?? ""} timed out`);
    return result;
  };
  const main = store.loc.folder;
  const proof = task.proof || findProof(artifactsOf(input.root, main, input.artifactsDir), store.ref(task));
  const out: Json = {
    ...(task.verdict ? { verdict: task.verdict } : {}),
    summary: task.summary ?? null,
    details: task.details ?? null,
    proof: proof ?? null,
    artifacts: taskArtifacts({ root: input.root, folder: main, ref: store.ref(task), proof, dir: input.artifactsDir }),
  };
  if (store.loc.kind !== "repo") {
    return { ...out, git: false, commits: { count: 0, list: [] }, diff: null };
  }

  let commits: [string, string][] = [];
  let files: Map<string, [number, number]> | null = new Map();
  if (task.mode === "worktree" && task.branch) {
    // Its branch past where it meets its base: exactly what Accept merges.
    const tip = checked(main, ["rev-parse", "--verify", "--quiet", `refs/heads/${task.branch}`]);
    const tipRef = tip.ok && tip.out ? tip.out : task.head;
    const base = task.base || "main";
    const since = checked(main, ["rev-parse", "--verify", "--quiet", base]).ok ? base : task.start;
    if (tipRef && since) {
      const log = checked(main, ["log", FORMAT, `${since}..${tipRef}`]);
      commits = log.ok ? log.out.split("\n").filter((line) => line.includes("\t")).map((line) => line.split("\t", 2) as [string, string]) : [];
      const diff = checked(main, ["diff", "--numstat", `${since}...${tipRef}`]);
      if (diff.ok) numstat(diff.out, files);
      else files = null;
    }
    out.scope = `${task.branch} into ${base}`;
  } else {
    // In the folder itself: the commits made here while it worked (other work committed here
    // meanwhile counts too, so the card says "while it worked").
    const start = Math.floor((task.started_at || 0) / 1000);
    const end = Math.floor((task.ready_at || 0) / 1000) + 60 || null;
    const range = [`--since=@${start}`, ...(end ? [`--until=@${end}`] : [])];
    const log = checked(main, ["log", FORMAT, ...range]);
    commits = log.ok ? log.out.split("\n").filter((line) => line.includes("\t")).map((line) => line.split("\t", 2) as [string, string]) : [];
    const diff = checked(main, ["log", "--numstat", "--format=", ...range]);
    if (diff.ok) numstat(diff.out, files);
    else files = null;
    out.scope = "committed here while it worked";
  }

  const list = [...(files ?? new Map())].sort((a, b) => (b[1][0] + b[1][1]) - (a[1][0] + a[1][1]));
  return {
    ...out,
    git: true,
    commits: { count: commits.length, list: commits.slice(0, FEW).map(([sha, subject]) => ({ sha, subject })) },
    diff: files === null ? null : {
      files: files.size,
      added: list.reduce((sum, [, [added]]) => sum + added, 0),
      removed: list.reduce((sum, [, [, removed]]) => sum + removed, 0),
      list: list.slice(0, FEW).map(([path, [added, removed]]) => ({ path, added, removed })),
    },
  };
}
