// Where a folder's tasks live: one row per list in the database, one row per task.
// IO only: what a task means is decided in kernel/.
//
// A task's scalar fields are columns; its objects and arrays (`agents`, `backup`, and whatever
// else a flow sets) are values on its row.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import type { Database } from "bun:sqlite";
import { parseRef } from "../../kernel/task-ref.ts";
import { dlopen, FFIType } from "bun:ffi";

export type Json = Record<string, any>;
export type Loc = { folder: string; kind: "repo" | "folder"; name: string; common: string | null };
export type Task = Json;
export type StoreData = Json & { tasks: Task[] };
/** Where lists live and what "home" means for a slug: nothing here reads the environment. */
export type StoreRoot = { dir: string; home: string; db: Database };

const STATES = new Set(["todo", "running", "ready", "done"]);

// A list is flocked while it is read and written, through libc: without it two writers could each
// read a list and the second save would drop the first one's task.
const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_UN = 8;
const LOCK_NB = 4;
let flock: ((fd: number, operation: number) => number) | null = null;
try {
  flock = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  }).symbols.flock;
} catch {
  flock = null;
}

/** The lock files this process holds, and how. flock() on a second handle that conflicts with the
 *  first blocks forever — and it blocks the whole event loop, so a service that opens one store
 *  for writing twice stops answering anything. A conflicting second open is refused instead: the
 *  caller gets an error it can log and skip. Two readers still share one lock, as they always did. */
const held = new Map<string, { write: boolean; count: number; first: string }>();

/** Take a lock file; the function that lets it go. */
function acquire(lockPath: string, write: boolean): () => void {
  const current = held.get(lockPath);
  // The refusal names who holds it: a leaked handle is otherwise invisible until something waits.
  if (current && (current.write || write)) {
    throw new Error(`${lockPath} is already locked in this process (held by ${current.first})`);
  }
  const handle = openSync(lockPath, "a");
  flock?.(handle, write ? LOCK_EX : LOCK_SH);
  const first = current?.first ?? (new Error("acquired").stack ?? "").split("\n").slice(2, 6).map((line) => line.trim()).join(" <- ");
  held.set(lockPath, { write: current?.write ?? write, count: (current?.count ?? 0) + 1, first });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const now = held.get(lockPath);
    if (now && --now.count <= 0) held.delete(lockPath);
    flock?.(handle, LOCK_UN);
    closeSync(handle);
  };
}

/** The lists this process has open, and how. A list is a read-modify-write: two spans over one
 *  list would each save what it read, and the second save would drop the first one's task. The
 *  database makes each save whole, not the span before it, so a conflicting second open is refused
 *  instead of waiting — a service that blocked here would stop answering anything. Two readers
 *  still share a list, as they always did. */
const spans = new Map<string, { write: boolean; count: number; first: string }>();

function acquireSpan(slug: string, write: boolean): () => void {
  const current = spans.get(slug);
  // The refusal names who holds it: a leaked span is otherwise invisible until something is refused.
  if (current && (current.write || write)) {
    throw new Error(`the list ${slug} is already locked in this process (held by ${current.first})`);
  }
  const first = current?.first ?? (new Error("acquired").stack ?? "").split("\n").slice(2, 6).map((line) => line.trim()).join(" <- ");
  spans.set(slug, { write: current?.write ?? write, count: (current?.count ?? 0) + 1, first });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const now = spans.get(slug);
    if (now && --now.count <= 0) spans.delete(slug);
  };
}

/** A read-modify-write of a file under its own lock (a pass and an agent may both write one):
 *  the lock is a `<path>.lock` file flocked exclusively. */
/** The lock without waiting: the function that lets it go, or null while another holds it. */
export function tryLock(path: string): (() => void) | null {
  mkdirSync(dirname(path), { recursive: true });
  const handle = openSync(`${path}.lock`, "a");
  // flock() reports a held lock by returning -1, not by throwing.
  if (flock && flock(handle, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(handle);
    return null;
  }
  if (!flock) { closeSync(handle); return () => {}; }
  return () => {
    flock?.(handle, LOCK_UN);
    closeSync(handle);
  };
}

export async function withLock<T>(path: string, body: () => T | Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true });
  const release = acquire(`${path}.lock`, true);
  try {
    return await body();
  } finally {
    release();
  }
}

export function storeRoot(dir: string | undefined, db: Database): StoreRoot {
  const home = process.env.HOME || homedir();
  return { dir: dir ?? process.env.COLLIE_TASK_STORE ?? join(home, ".local", "share", "collie", "tasks"), home, db };
}

/** The task folder for a path: a git repo's main checkout, or the folder itself. */
export function locate(root: StoreRoot, path: string): Loc {
  const real = realpathSync(path.startsWith("~/") ? join(root.home, path.slice(2)) : path);
  if (!existsSync(real) || !statSync(real).isDirectory()) throw new Error(`No such folder: ${real}`);
  let lines: string[] = [];
  try {
    lines = execFileSync("git", ["-C", real, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n");
  } catch {}
  if (lines.length === 2) {
    const [common, top] = lines;
    const main = common.endsWith("/.git") ? common.slice(0, -5) : top;
    return { folder: main, kind: "repo", name: basename(main) || "/", common };
  }
  return { folder: real, kind: "folder", name: real === root.home ? "~" : basename(real) || "/", common: null };
}

/** A folder's readable slug: folders in home drop the home part (~/dev/app -> dev-app, ~ -> home). */
export function slugOf(root: StoreRoot, folder: string): string {
  const rel = folder === root.home || folder.startsWith(`${root.home}/`) ? relative(root.home, folder) : folder;
  const base = rel === "." ? "home" : rel.replace(/^\/+/, "").replace(/\/+$/, "");
  return base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+/, "").replace(/-+$/, "") || "root";
}

/** The list's slug; two folders can share a slug ("a-b/c", "a/b-c"), so the second gets a hash. */
export function storePath(root: StoreRoot, folder: string): { slug: string; path: string } {
  let slug = slugOf(root, folder);
  const row = root.db.query("SELECT folder FROM task_lists WHERE slug = ?").get(slug) as { folder: string } | null;
  if (row && row.folder !== folder) slug = `${slug}-${createHash("sha1").update(folder).digest("hex").slice(0, 6)}`;
  return { slug, path: slug };
}

/** A task id prefix from a folder name: the initials of its words, or a single word's first letters. */
export function autoPrefix(name: string): string {
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[^A-Za-z]+/).filter(Boolean);
  let prefix = words.length > 1 ? words.map((word) => word[0]).join("").slice(0, 5) : (words[0]?.slice(0, 4) ?? "");
  if (prefix.length < 2) {
    const letters = words.join("");
    prefix = letters.length >= 2 ? letters.slice(0, 2) : "TASK";
  }
  return prefix.toUpperCase();
}

/** What in a list is a task list: an object with a string folder and a list of tasks. */
export const isTaskList = (data: unknown): boolean =>
  Boolean(data) && typeof (data as Json).folder === "string" && Array.isArray((data as Json).tasks);

const LIST_COLUMNS = "list_id, folder, kind, name, slug, prefix, next, automations, rest";
const TASK_COLUMNS = ["title", "prompt", "mode", "state", "created_at", "started_at", "ready_at", "done_at", "done_by",
  "space", "project", "worktree", "branch", "base", "head", "ended_at", "summary", "details", "archived", "playbook",
  "agents_md", "base_set", "agent", "model", "queued_at", "scheduled_for", "attention"] as const;
/** Columns that hold a value, not a scalar: {address: turns} is the shape ready_turns has. */
const TASK_VALUES = ["agents", "backup", "ready_turns"] as const;

const parse = (value: unknown): Json | null => (typeof value === "string" ? JSON.parse(value) : null);

function taskOf(row: Record<string, any>): Task {
  // A task keeps the keys it was written with: a column it has as null comes back as null, one it
  // never had stays absent. `absent` lists the columns the task has no key for.
  const absent = new Set<string>((parse(row.absent) as string[] | null) ?? []);
  const task: Json = { id: row.id };
  for (const name of TASK_COLUMNS) if (!absent.has(name)) task[name] = row[name] ?? null;
  for (const name of TASK_VALUES) {
    if (row[name] === null || row[name] === undefined) continue;
    task[name] = parse(row[name]);
  }
  return Object.assign(task, parse(row.rest) ?? {});
}

function rowOf(task: Task): (string | number | null)[] {
  const rest: Json = {};
  for (const [key, value] of Object.entries(task)) {
    if (key === "id" || (TASK_COLUMNS as readonly string[]).includes(key) || (TASK_VALUES as readonly string[]).includes(key)) continue;
    rest[key] = value;
  }
  return [
    ...TASK_COLUMNS.map((name) => (task[name] === undefined ? null : task[name])),
    ...TASK_VALUES.map((name) => (task[name] === undefined ? null : JSON.stringify(task[name]))),
    JSON.stringify(rest),
    JSON.stringify(TASK_COLUMNS.filter((name) => task[name] === undefined)),
  ];
}

/** One list as it is kept, or null when this root has none for that slug. */
export function readList(root: StoreRoot, slug: string): Json | null {
  const list = root.db.query(`SELECT ${LIST_COLUMNS} FROM task_lists WHERE slug = ?`).get(slug) as Record<string, any> | null;
  if (!list) return null;
  const tasks = (root.db.query("SELECT * FROM tasks WHERE list_id = ? ORDER BY id").all(list.list_id) as Record<string, any>[]).map(taskOf);
  return {
    version: 1, folder: list.folder, kind: list.kind, name: list.name, slug: list.slug,
    ...(list.prefix ? { prefix: list.prefix } : {}), next: list.next, tasks,
    ...(list.automations === null ? {} : { automations: parse(list.automations) }),
    ...(parse(list.rest) ?? {}),
  };
}

/** Every list in this root, as it is kept. */
export function storeFiles(root: StoreRoot): Json[] {
  const slugs = (root.db.query("SELECT slug FROM task_lists ORDER BY slug").all() as { slug: string }[]).map((row) => row.slug);
  return slugs.map((slug) => readList(root, slug)).filter((data): data is Json => data !== null);
}

/** {prefix: folder} for every list in this root but `skip`. */
export function prefixesInUse(root: StoreRoot, skip?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of root.db.query("SELECT slug, folder, prefix FROM task_lists").all() as { slug: string; folder: string; prefix: string }[]) {
    if (row.slug === skip || !row.prefix) continue;
    out[row.prefix] = row.folder;
  }
  return out;
}

export type Store = {
  loc: Loc;
  slug: string;
  path: string;
  data: StoreData;
  /** Whether it was opened for writing: a read-only store never saves. */
  write: boolean;
  dirty: boolean;
  newPrefix: boolean;
  key: (task: Task) => string;
  readonly prefix: string;
  ref: (task: Task) => string;
  find: (ref: string) => Task;
  /**
   * Writes the list when something changed and the command completed, and lets go of the lock.
   * A command that failed or stepped aside passes false: a list is saved only on a clean exit, so
   * a failed command leaves it as it was.
   */
  close: (commit?: boolean) => void;
};

/**
 * Opens a folder's list, and makes the corrections a list always needs: the folder's own fields,
 * the slug, the id counter and an id prefix unique in this root. Nothing is written until close().
 *
 * The service takes its turn over the stores, so one list is never read by one command while
 * another is saving it; the write itself is one transaction.
 */
export function openStore(root: StoreRoot, loc: Loc, write = true): Store {
  const { slug, path } = storePath(root, loc.folder);
  const existing = root.db.query("SELECT list_id, folder, slug FROM task_lists WHERE slug = ?").get(slug) as { list_id: number; folder: string; slug: string } | null;
  const data = (readList(root, slug) ?? {}) as StoreData;
  data.version ??= 1;
  data.folder = loc.folder;
  data.kind = loc.kind;
  data.name = loc.name;
  let dirty = false;
  if (data.slug !== slug && existing) dirty = true;
  data.slug = slug;
  data.next ??= 1;
  data.tasks ??= [];
  for (const task of data.tasks) {
    if (!STATES.has(task.state)) {
      throw new Error(`${path} has a task with unsupported state ${JSON.stringify(task.state)}; expected todo, running, ready or done.`);
    }
  }
  let newPrefix = false;
  if (write && !data.prefix) {
    const taken = prefixesInUse(root, slug);
    const base = autoPrefix(basename(loc.folder));
    let candidate = base;
    for (let n = 2; taken[candidate]; n++) candidate = `${base}${n}`;
    data.prefix = candidate;
    newPrefix = dirty = Boolean(data.tasks.length) || Boolean(existing);
  }
  const prefixNow = (): string => data.prefix || autoPrefix(basename(loc.folder));
  const release = acquireSpan(slug, write);
  return {
    loc, slug, path, data, write, newPrefix,
    get dirty() { return dirty; },
    set dirty(value: boolean) { dirty = value; },
    key: (task) => `${slug}#${task.id}`,
    get prefix() { return prefixNow(); },
    ref: (task) => `${prefixNow()}-${task.id}`,
    find: (ref) => {
      const { prefix, number } = parseRef(ref);
      if (prefix && prefix !== prefixNow()) throw new Error(`${prefix}-${number} isn't a task in ${loc.folder} (its tasks are ${prefixNow()}-n).`);
      const task = data.tasks.find((item) => item.id === number);
      if (!task) throw new Error(`No task ${prefixNow()}-${number} in ${loc.folder}.`);
      return task;
    },
    close: (commit = true) => {
      try {
        if (!(commit && write && dirty)) return;
        root.db.transaction(() => {
          const { automations, tasks, version: _version, folder: _folder, kind: _kind, name: _name, slug: _slug, prefix, next, ...rest } = data as Json;
          const listId = (existing?.list_id
            ?? Number(root.db.query("INSERT INTO task_lists (folder, kind, name, slug, prefix, next, automations, rest) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING list_id")
              .get(loc.folder, loc.kind, loc.name, slug, prefix ?? "", next ?? 1,
                automations === undefined ? null : JSON.stringify(automations), JSON.stringify(rest)).list_id));
          root.db.run("UPDATE task_lists SET folder = ?, kind = ?, name = ?, prefix = ?, next = ?, automations = ?, rest = ? WHERE list_id = ?",
            loc.folder, loc.kind, loc.name, prefix ?? "", next ?? 1,
            automations === undefined ? null : JSON.stringify(automations), JSON.stringify(rest), listId);
          root.db.run("DELETE FROM tasks WHERE list_id = ?", listId);
          const insert = root.db.query(`INSERT INTO tasks (list_id, id, ${TASK_COLUMNS.join(", ")}, ${TASK_VALUES.join(", ")}, rest, absent)
            VALUES (?, ?, ${TASK_COLUMNS.map(() => "?").join(", ")}, ${TASK_VALUES.map(() => "?").join(", ")}, ?, ?)`);
          for (const task of tasks) insert.run(listId, task.id, ...rowOf(task));
        })();
      } finally {
        release();
      }
    },
  };
}
