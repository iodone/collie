// Why a start has to wait, in plain words — the parts of it that are the task layer's own:
// what a task depends on, and how many tasks are at work in its list.
//
// Whether the machine itself has room is not this layer's to judge; a caller that cannot answer
// that hands the start back.

import { dependencyParts, type Dependency } from "./task-deps.ts";

export type Json = Record<string, any>;

/** Canonical refs whose tasks still exist and aren't done. */
export function pendingDependencies(input: {
  task: Json; prefix: string;
  /** A dependency's state: this list's own task, or null when it no longer exists. */
  stateOf: (dep: Dependency) => string | null;
}): string[] {
  const pending: string[] = [];
  for (const ref of input.task.depends_on ?? []) {
    const dep = dependencyParts(input.prefix, ref);
    const state = input.stateOf(dep);
    if (!["done", "gone", null].includes(state as string | null)) pending.push(dep.ref);
  }
  return pending;
}

/** Why a start has to wait, or null when nothing this layer sees holds it. */
export function queueReason(input: { pending: string[]; running: number; maxRunning: number }): string | null {
  if (input.pending.length > 0) return `after ${input.pending.join(", ")}`;
  if (input.running >= input.maxRunning) {
    return input.running === 1 ? "1 task is running here" : `${input.running} tasks are running here`;
  }
  return null;
}

/** A running task whose agent started moments ago: it is at work before herdr has shown it. */
export const startedMomentsAgo = (task: Json, now: number): boolean => {
  const last = task.agents?.length ? task.agents.at(-1) : {};
  return task.state === "running" && now - (last.at || 0) < 30_000;
};

/** A task is at work: one started moments ago, or a running task with an agent still at work. */
export function atWork(input: { task: Json; now: number; anyRunning: boolean }): boolean {
  return startedMomentsAgo(input.task, input.now) || (input.task.state === "running" && input.anyRunning);
}
