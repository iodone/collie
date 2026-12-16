// A task's dependencies: canonical refs, and the rules that refuse an unknown task or a loop.
// Pure: the list's prefix and tasks are passed in. A dependency on another machine or another
// list has to be asked for over there; the caller decides what to do about that.

import { parseRef } from "./task-ref.ts";

export type Json = Record<string, any>;

const REMOTE = /^(.+?)[:/]([A-Za-z]+[0-9]*-[0-9]+)$/;

export type Dependency = { ref: string; machine: string | null; prefix: string; id: number };

/** A canonical task ref as {ref, machine, prefix, id}. A local numeric id takes this list's prefix. */
export function dependencyParts(prefix: string, ref: string): Dependency {
  let machine: string | null = null;
  let text = String(ref).trim();
  const remote = REMOTE.exec(text);
  if (remote) {
    machine = remote[1];
    text = remote[2];
  }
  const parsed = parseRef(text);
  const depPrefix = parsed.prefix ?? prefix;
  return { ref: `${machine ? `${machine}:` : ""}${depPrefix}-${parsed.number}`, machine, prefix: depPrefix, id: parsed.number };
}

/** Comma / whitespace separated task refs as unique canonical refs, in the order given. */
export function parseDependsOn(prefix: string, text: string | undefined): string[] {
  const refs: string[] = [];
  for (const part of (text ?? "").split(/[,\s]+/)) {
    if (!part.trim()) continue;
    const ref = dependencyParts(prefix, part).ref;
    if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

/** True when a dependency has to be read from another machine or another list. */
export const isForeign = (prefix: string, dep: Dependency): boolean => dep.machine !== null || dep.prefix !== prefix;

export type ListView = { prefix: string; tasks: Json[]; ref: (task: Json) => string };

/** Sets canonical dependency refs, refusing unknown tasks and dependency loops. */
export function setDependsOn(input: { list: ListView; task: Json; refs: string[] }): { foreign: Dependency[] } {
  const { list, task } = input;
  const known = new Map<number, Json>(list.tasks.map((item) => [item.id, item]));
  const deps = input.refs.map((ref) => dependencyParts(list.prefix, ref));
  const foreign = deps.filter((dep) => isForeign(list.prefix, dep));
  for (const dep of deps) {
    if (isForeign(list.prefix, dep)) continue;
    if (!known.has(dep.id)) throw new Error(`No task ${list.prefix}-${dep.id} here.`);
  }

  const seen = new Set<string>();
  const todo = [...input.refs];
  while (todo.length > 0) {
    const ref = todo.pop()!;
    const dep = dependencyParts(list.prefix, ref);
    if (!isForeign(list.prefix, dep) && dep.id === task.id) {
      throw new Error(`That makes a loop: ${list.ref(task)} would end up waiting for itself.`);
    }
    if (seen.has(ref) || isForeign(list.prefix, dep) || !known.has(dep.id)) continue;
    seen.add(ref);
    todo.push(...(known.get(dep.id)!.depends_on ?? []));
  }
  task.depends_on = deps.map((dep) => dep.ref);
  return { foreign };
}
