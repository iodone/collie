import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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

/** The Task → object index. A missing file is no objects; one that cannot be read is an error:
 * a guard that silently sees nothing would let a second Task spawn beside the first. */
export function loadObjects(stateDir: string): Record<string, TaskObject> {
  const path = join(stateDir, FILE);
  if (!existsSync(path)) return {};
  let tasks: unknown;
  try {
    tasks = JSON.parse(readFileSync(path, "utf8"))?.tasks;
  } catch (error) {
    throw new Error(`task-objects index at ${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  return tasks && typeof tasks === "object" && !Array.isArray(tasks) ? tasks as Record<string, TaskObject> : {};
}

/** Merge, never overwrite: one Task's object is one entry and a write must not drop the others. */
export function recordObject(stateDir: string, ref: string, object: TaskObject, at: string): void {
  const path = join(stateDir, FILE);
  const tasks = loadObjects(stateDir);
  tasks[ref] = { ...tasks[ref], ...object, at };
  mkdirSync(dirname(path), { recursive: true });
  // Written whole or not at all: a half-written index reads as no objects, and the guard that
  // reads it would silently stop refusing a second Task.
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`);
  renameSync(temporary, path);
}
