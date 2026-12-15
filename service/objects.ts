import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * What a Task is about, in the Message object's own words: `{ kind: "mr", id: "olap/sol-datum!90" }`.
 * The kind is Collie's own (`mr` covers a GitHub pull request too); the id is the one
 * `objectIdFor` built, so two Tasks about one object compare equal without parsing anything.
 * Not a proof anchor: those are the `commit:*` / `file:*` refs a Receipt has to carry.
 */
export interface TaskObject {
  kind: string;
  id: string;
  at?: string;
}

const FILE = "task-objects.json";

/** `--object mr:olap/sol-datum!90` → `{ kind: "mr", id: "olap/sol-datum!90" }`. */
export function parseObjectFlag(value: string | undefined): TaskObject | null {
  if (value === undefined) return null;
  const index = value.indexOf(":");
  if (index <= 0 || index === value.length - 1) {
    throw new Error(`--object 需要 <kind>:<id>（如 mr:olap/sol-datum!90），收到 ${value}`);
  }
  return { kind: value.slice(0, index), id: value.slice(index + 1) };
}

export function sameObject(a: TaskObject | null | undefined, b: TaskObject | null | undefined): boolean {
  return Boolean(a && b && a.kind === b.kind && a.id === b.id);
}

/** The Task → object index. A missing or unreadable file is simply no objects. */
export function loadObjects(stateDir: string): Record<string, TaskObject> {
  const path = join(stateDir, FILE);
  if (!existsSync(path)) return {};
  try {
    const tasks = JSON.parse(readFileSync(path, "utf8"))?.tasks;
    return tasks && typeof tasks === "object" && !Array.isArray(tasks) ? tasks as Record<string, TaskObject> : {};
  } catch {
    return {};
  }
}

/** Merge, never overwrite: one Task's object is one entry and a write must not drop the others. */
export function recordObject(stateDir: string, ref: string, object: TaskObject, at: string): void {
  const path = join(stateDir, FILE);
  const tasks = loadObjects(stateDir);
  tasks[ref] = { ...tasks[ref], ...object, at };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`);
}
