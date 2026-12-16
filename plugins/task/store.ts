// Where a folder's tasks live (<root.dir>/<slug>.json) and the shape one list has.
// IO only: what a task means is decided in kernel/.
//
// The format is the vendored collie's, so a list written here is read there and the other
// way round. That stays true until the store moves behind the service for good.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { parseRef } from "../../kernel/task-ref.ts";
import { dlopen, FFIType } from "bun:ffi";

export type Json = Record<string, any>;
export type Loc = { folder: string; kind: "repo" | "folder"; name: string; common: string | null };
export type Task = Json;
export type StoreData = Json & { tasks: Task[] };
/** Where lists live and what "home" means for a slug: nothing here reads the environment. */
export type StoreRoot = { dir: string; home: string };

const STATES = new Set(["todo", "running", "ready", "done"]);

// The vendored store flocks its lock file. So does this, through libc: without it two writers
// could each read a list and the second save would drop the first one's task.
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

/** A read-modify-write of a file under its own lock (the scheduler and an agent may both write
 *  one): the lock is a `<path>.lock` file flocked exclusively, as the vendored store does. */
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

export function storeRoot(dir?: string): StoreRoot {
  const home = process.env.HOME || homedir();
  return { dir: dir ?? process.env.COLLIE_TASK_STORE ?? join(home, ".local", "share", "collie", "tasks"), home };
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

/** The list's path; two folders can share a slug ("a-b/c", "a/b-c"), so the second gets a hash. */
export function storePath(root: StoreRoot, folder: string): { slug: string; path: string } {
  let slug = slugOf(root, folder);
  let path = join(root.dir, `${slug}.json`);
  if (existsSync(path)) {
    try {
      const folderInFile = JSON.parse(readFileSync(path, "utf8"))?.folder;
      if (folderInFile != null && folderInFile !== folder) {
        slug = `${slug}-${createHash("sha1").update(folder).digest("hex").slice(0, 6)}`;
        path = join(root.dir, `${slug}.json`);
      }
    } catch {}
  }
  return { slug, path };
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

export function readList(path: string): Json | null {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/** What in the store directory is a folder's task list: an object with a string folder and a list of tasks. */
export const isTaskList = (data: unknown): boolean =>
  Boolean(data) && typeof (data as Json).folder === "string" && Array.isArray((data as Json).tasks);

export function storeFiles(root: StoreRoot): string[] {
  if (!existsSync(root.dir)) return [];
  return readdirSync(root.dir).filter((name) => name.endsWith(".json")).sort()
    .map((name) => join(root.dir, name)).filter((path) => isTaskList(readList(path)));
}

/** {prefix: folder} for every list in this root but `skip`. */
export function prefixesInUse(root: StoreRoot, skip?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const path of storeFiles(root)) {
    if (path === skip) continue;
    const data = readList(path);
    if (isTaskList(data) && data!.prefix) out[data!.prefix] = data!.folder;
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
   * A command that failed or stepped aside passes false: the vendored store saves only on a clean
   * exit, so a failed command leaves the list as it was.
   */
  close: (commit?: boolean) => void;
};

/**
 * Opens a folder's list, taking the same lock file and making the same corrections the vendored
 * store does: the folder's own fields, the slug, the id counter and an id prefix unique in this
 * root. Nothing is written until close().
 *
 * The lock is the file the vendored store flocks, taken the same way (LOCK_EX to write, LOCK_SH to
 * read), so a list is never read by one writer while another is saving it.
 */
export function openStore(root: StoreRoot, loc: Loc, write = true): Store {
  const { slug, path } = storePath(root, loc.folder);
  mkdirSync(root.dir, { recursive: true });
  const unlock = acquire(join(root.dir, `.${basename(path)}.lock`), write);
  let data: StoreData;
  if (existsSync(path)) {
    try { data = JSON.parse(readFileSync(path, "utf8")); }
    catch { unlock(); throw new Error(`${path} isn't valid JSON. Fix it first.`); }
  } else data = {} as StoreData;
  data.version ??= 1;
  data.folder = loc.folder;
  data.kind = loc.kind;
  data.name = loc.name;
  let dirty = false;
  if (data.slug !== slug && existsSync(path)) dirty = true;
  data.slug = slug;
  data.next ??= 1;
  data.tasks ??= [];
  for (const task of data.tasks) {
    if (!STATES.has(task.state)) {
      unlock();
      throw new Error(`${path} has a task with unsupported state ${JSON.stringify(task.state)}; expected todo, running, ready or done.`);
    }
  }
  let newPrefix = false;
  if (write && !data.prefix) {
    const taken = prefixesInUse(root, path);
    const base = autoPrefix(basename(loc.folder));
    let candidate = base;
    for (let n = 2; taken[candidate]; n++) candidate = `${base}${n}`;
    data.prefix = candidate;
    newPrefix = dirty = Boolean(data.tasks.length) || existsSync(path);
  }
  const prefixNow = (): string => data.prefix || autoPrefix(basename(loc.folder));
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
      if (commit && write && dirty) {
        const temporary = `${path}.${process.pid}.tmp`;
        writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`);
        renameSync(temporary, path);
      }
      unlock();
    },
  };
}
