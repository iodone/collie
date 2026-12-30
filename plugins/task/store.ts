// Where a folder's tasks live: one row per list in the database, one row per task.
// IO only: what a task means is decided in kernel/.
//
// A task's scalar fields are columns; its objects and arrays (`agents`, `backup`, and whatever
// else a flow sets) are values on its row.

import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync, realpathSync, statSync} from "node:fs";
import {homedir} from "node:os";
import {basename, join, relative} from "node:path";
import type {Database} from "bun:sqlite";
import {parseRef} from "../../kernel/task-ref.ts";

export type Json = Record<string, any>;
export type Loc = { folder: string; kind: "repo" | "folder"; name: string; common: string | null };
export type Task = Json;
export type StoreData = Json & { tasks: Task[] };
/** Where lists live and what "home" means for a slug: nothing here reads the environment. */
export type StoreRoot = { dir: string; home: string; db: Database };

const STATES = new Set(["todo", "running", "ready", "done"]);

export function storeRoot(dir: string | undefined, db: Database): StoreRoot {
  const home = process.env.HOME || homedir();
  return { dir: dir ?? process.env.COLLIE_TASK_STORE ?? join(home, ".local", "share", "collie", "tasks"), home, db };
}

/** A folder path with symlinks resolved when it exists: /var and /private/var name one list. */
function realFolder(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/** The task folder for a path: a git repo's main checkout, or the folder itself. */
export function locate(root: StoreRoot, path: string): Loc {
  const real = realpathSync(path.startsWith("~/") ? join(root.home, path.slice(2)) : path);
  if (!existsSync(real) || !statSync(real).isDirectory()) throw new Error(`No such folder: ${real}`);
  let lines: string[] = [];
  try {
    lines = execFileSync("git", ["-C", real, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000, killSignal: "SIGKILL" }).trim().split("\n");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT") {
      throw new Error(`git rev-parse in ${real} timed out after 5000ms`);
    }
  }
  if (lines.length === 2) {
    const [common, top] = lines;
    const main = common.endsWith("/.git") ? common.slice(0, -5) : top;
    return { folder: main, kind: "repo", name: basename(main) || "/", common };
  }
  return { folder: real, kind: "folder", name: real === root.home ? "~" : basename(real) || "/", common: null };
}

/** A folder's readable slug: folders in home drop the home part (~/dev/app -> dev-app, ~ -> home). */
export function slugOf(root: StoreRoot, folder: string): string {
  const home = realFolder(root.home);
  const real = realFolder(folder);
  const rel = real === home || real.startsWith(`${home}/`) ? relative(home, real) : real;
  const base = rel === "." ? "home" : rel.replace(/^\/+/, "").replace(/\/+$/, "");
  return base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+/, "").replace(/-+$/, "") || "root";
}

/** The list's slug; two folders can share a slug ("a-b/c", "a/b-c"), so the second gets a hash. */
export function storePath(root: StoreRoot, folder: string): { slug: string; path: string } {
  const real = realFolder(folder);
  let slug = slugOf(root, real);
  const row = root.db.query("SELECT folder FROM task_lists WHERE slug = ?").get(slug) as { folder: string } | null;
  if (row && realFolder(row.folder) !== real) slug = `${slug}-${createHash("sha1").update(real).digest("hex").slice(0, 6)}`;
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

const LIST_COLUMNS = "list_id, folder, slug, prefix, next, data";

/** A list's automations, in the order the list has them. */
function automationsOf(db: Database, listId: number): Json[] {
  return (db.query("SELECT data FROM automations WHERE list_id = ? ORDER BY position").all(listId) as { data: string }[]).map((row) => JSON.parse(row.data));
}

/** What a task is filtered by, as columns. The task itself is the row's `data`: a key it has is
 *  there, a key it never had is not, and nothing has to say which is which. */
const TASK_INDEX = ["state", "space", "object_kind", "object_id", "created_at"] as const;

function taskOf(row: Record<string, any>): Task {
  return JSON.parse(row.data);
}

function rowOf(task: Task): (string | number | null)[] {
  return TASK_INDEX.map((name) => (task[name] === undefined ? null : task[name]));
}

/** One list as it is kept, or null when this root has none for that slug. */
export function readList(root: StoreRoot, slug: string): Json | null {
  const list = root.db.query(`SELECT ${LIST_COLUMNS} FROM task_lists WHERE slug = ?`).get(slug) as Record<string, any> | null;
  if (!list) return null;
  const tasks = (root.db.query("SELECT * FROM tasks WHERE list_id = ? ORDER BY id").all(list.list_id) as Record<string, any>[]).map(taskOf);
  const automations = automationsOf(root.db, list.list_id);
  return {
    ...JSON.parse(list.data),
    folder: list.folder, slug: list.slug,
    ...(list.prefix ? { prefix: list.prefix } : {}), next: list.next, tasks,
    ...(automations.length ? { automations } : {}),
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
  /** Writes the list when something changed, and keeps it open. */
  flush: () => void;
};

/**
 * Opens a folder's list, and makes the corrections a list always needs: the folder's own fields,
 * the slug, the id counter and an id prefix unique in this root. Nothing is written until close()
 * or a flush().
 *
 * Two commands over one list each read what there is; the write itself is one transaction, and a
 * save over a read that is no longer current is refused.
 */
export function openStore(root: StoreRoot, loc: Loc, write = true): Store {
  const folder = realFolder(loc.folder);
  const { slug, path } = storePath(root, folder);
  const existing = root.db.query("SELECT list_id, folder, slug FROM task_lists WHERE slug = ?").get(slug) as { list_id: number; folder: string; slug: string } | null;
  const raw = readList(root, slug);
  const data = (raw ?? {}) as StoreData;
  // What this open read, so a save can refuse to land over someone else's change.
  let seen = write ? JSON.stringify(raw ?? null) : null;
  data.version ??= 1;
  data.folder = folder;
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
  /** Writes what changed and keeps the list open: the state the database shows catches up with
   *  the flow before it starts something a reader can see. */
  const flush = (): void => {
    if (!(write && dirty)) return;
    root.db.transaction(() => {
      // The database makes the save whole; a read that is no longer current is refused.
      if (JSON.stringify(readList(root, slug) ?? null) !== seen) throw new Error(`the list ${slug} changed while it was open`);
      const { automations, tasks, folder: _folder, slug: _slug, prefix, next, ...rest } = data as Json;
      const listId = (existing?.list_id
        ?? Number(root.db.query("INSERT INTO task_lists (folder, slug, prefix, next, data) VALUES (?, ?, ?, ?, ?) RETURNING list_id")
          .get(folder, slug, prefix ?? "", next ?? 1, JSON.stringify(rest)).list_id));
      root.db.run("UPDATE task_lists SET folder = ?, slug = ?, prefix = ?, next = ?, data = ? WHERE list_id = ?",
        folder, slug, prefix ?? "", next ?? 1, JSON.stringify(rest), listId);
      // The list's automations are rows of their own, replaced whole with the list.
      root.db.run("DELETE FROM automations WHERE list_id = ?", listId);
      const insertAutomation = root.db.query("INSERT INTO automations (list_id, position, id, data) VALUES (?, ?, ?, ?)");
      (automations ?? []).forEach((automation: Json, position: number) =>
        insertAutomation.run(listId, position, automation?.id ?? null, JSON.stringify(automation)));
      root.db.run("DELETE FROM tasks WHERE list_id = ?", listId);
      const insert = root.db.query(`INSERT INTO tasks (list_id, id, ${TASK_INDEX.join(", ")}, data)
        VALUES (?, ?, ${TASK_INDEX.map(() => "?").join(", ")}, ?)`);
      for (const task of tasks) insert.run(listId, task.id, ...rowOf(task), JSON.stringify(task));
      })();
      seen = JSON.stringify(readList(root, slug) ?? null);
      dirty = false;
  };
  return {
    loc: { ...loc, folder }, slug, path, data, write, newPrefix,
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
    close: (commit = true) => { if (commit) flush(); },
    flush,
  };
}
