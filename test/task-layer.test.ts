import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { progressClock, reportOf, viewTask } from "../kernel/task.ts";
import { startsWords } from "../kernel/when.ts";
import { parseLeft, fit, taskStatus, type StatusReader } from "../kernel/task-status.ts";
import { parseRef } from "../kernel/task-ref.ts";
import { locate, openStore, readList, slugOf, storePath, storeRoot, type Json, type StoreRoot } from "../plugins/task/store.ts";
import { libraryPath as artifactSlug, writeArtifacts } from "../plugins/artifacts/library.ts";
import { scratchRoot, seedList } from "./support/store.ts";
import { listTasks } from "../service/flows/task-list.ts";
import { showTask } from "../service/flows/task-show.ts";
import { editTask } from "../service/flows/task-edit.ts";
import { addTask } from "../service/flows/task-add.ts";
import { readyTask } from "../service/flows/task-ready.ts";
import { completeTask, releaseTask } from "../service/flows/task-complete.ts";
import { startTask } from "../service/flows/task-start.ts";
import { branchFor, branchPatternProblem, folderFor, git } from "../plugins/task/worktree.ts";
import { evidenceOf } from "../plugins/task/evidence.ts";
import { findLog, refreshSessions, sessionOf } from "../plugins/herdr/sessions.ts";
import { newWatchState, watchAgents } from "../service/flows/task-watch.ts";
import { noWindow, retagTabs } from "../plugins/herdr/tabs.ts";
import { tickRunnable } from "../service/flows/task-tick.ts";
import { rmTask } from "../service/flows/task-rm.ts";
import { configTask } from "../service/flows/task-config.ts";
import { switchTask } from "../service/flows/task-switch.ts";
import { archiveAfterMs, archivePass, endDonePass, lostLogsPass, memoryGuard, stopSchedulerPass } from "../service/flows/task-passes.ts";
import { baseArgv, lostMessage, resumeArgv, revivePass, shellLine, taskRef } from "../service/flows/task-revive.ts";
import { holdLimits, holdReason, machineLimits } from "../kernel/machine.ts";
import { sampleMachine } from "../plugins/machine/sample.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

// The ported task layer's own net: the assertions the vendored tests make about a list and a task
// view, made here against the port. test/parity-ported.test.ts compares whole runs; this pins the
// pieces, so a change that breaks one of them says which.

const task = (over: Json = {}): Json => ({
  id: 1, title: "First", prompt: "", mode: "here", state: "todo",
  created_at: 1_700_000_000_000, started_at: null, ready_at: null, done_at: null, done_by: null,
  space: "alpha", project: null, worktree: null, branch: null, base: null, start: null,
  agents: [], progress: null, summary: null, details: null, proof: null, depends_on: [],
  ...over,
});

function sandbox(): { root: StoreRoot; folder: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "collie-task-layer-"));
  mkdirSync(join(dir, "folder"), { recursive: true });
  mkdirSync(join(dir, "tasks"), { recursive: true });
  const folder = realpathSync(join(dir, "folder"));
  return { root: scratchRoot(dir), folder, dir };
}

function seed(root: StoreRoot, folder: string, data: Json): string {
  const slug = storePath(root, folder).slug;
  seedList(root, folder, data);
  return slug;
}

/** The list as the store keeps it. */
const listOf = (root: StoreRoot, folder: string): Json => readList(root, storePath(root, folder).slug)!;
/** The list's text, to compare before and after a command that must not write. */
const snapshot = (root: StoreRoot, folder: string): string => JSON.stringify(listOf(root, folder));

describe("ported store", () => {
  test("a list without a prefix takes one that is free in its root", () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", next: 2, tasks: [task()] });
      // The list as an older Collie left it: no prefix yet (the store picks one when it opens it).
      root.db.run("UPDATE task_lists SET prefix = '' WHERE slug = ?", storePath(root, folder).slug);
      const store = openStore(root, locate(root, folder));
      expect(store.prefix).toBe("FOLD");
      expect(store.newPrefix).toBe(true);
      store.close();
      expect(listOf(root, folder).prefix).toBe("FOLD");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a prefix already taken in the root gets a number", () => {
    const { root, folder, dir } = sandbox();
    try {
      const other = realpathSync(mkdirSync(join(dir, "elsewhere"), { recursive: true }));
      seedList(root, other, { folder: other, prefix: "FOLD", tasks: [] });
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", next: 2, tasks: [task()] });
      const store = openStore(root, locate(root, folder));
      expect(store.prefix).toBe("FOLD2");
      store.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a folder reached through a symlink names the same list as its real path", () => {
    const { root, folder, dir } = sandbox();
    try {
      const alias = join(dir, "alias");
      symlinkSync(folder, alias);
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task()] });
      expect(slugOf(root, alias)).toBe(slugOf(root, folder));
      expect(storePath(root, alias).slug).toBe(storePath(root, folder).slug);
      expect(readList(root, storePath(root, alias).slug)?.tasks[0].title).toBe("First");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("opening a symlinked folder stores and reads it as its real path", () => {
    const { root, folder, dir } = sandbox();
    try {
      const alias = join(dir, "alias");
      symlinkSync(folder, alias);
      const loc = { ...locate(root, folder), folder: alias };
      const first = openStore(root, loc);
      first.data.tasks.push(task());
      first.dirty = true;
      first.close(true);
      expect(first.loc.folder).toBe(folder);
      expect(first.prefix).toBe("FOLD");
      expect(listOf(root, folder).folder).toBe(folder);
      const second = openStore(root, loc);
      expect(second.slug).toBe(storePath(root, folder).slug);
      expect(second.data.tasks).toHaveLength(1);
      second.close(false);
      root.db.run("UPDATE task_lists SET folder = ? WHERE slug = ?", alias, storePath(root, folder).slug);
      expect(storePath(root, folder).slug).toBe(slugOf(root, folder));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a list whose slug changed is corrected and saved", () => {
    const { root, folder, dir } = sandbox();
    try {
      const path = seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", slug: "stale", next: 1, tasks: [] });
      const store = openStore(root, locate(root, folder));
      expect(store.slug).toBe(slugOf(root, folder));
      store.close();
      expect(readList(root, path).slug).toBe(slugOf(root, folder));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task's flag comes back as a flag", () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ base_set: true })] });
      expect(readList(root, storePath(root, folder).slug).tasks[0].base_set).toBe(true);
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ base_set: false })] });
      expect(readList(root, storePath(root, folder).slug).tasks[0].base_set).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task with an unsupported state is refused", () => {
    const { root, folder, dir } = sandbox();
    try {
      // The database is what refuses it: a row with a state the store does not know is never written.
      expect(() => seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ state: "weird" })] }))
        .toThrow(/task_state/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task is found by its ref, its number or its label key, and only in its own list", () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [task(), task({ id: 2 })] });
      const store = openStore(root, locate(root, folder), false);
      expect(store.find("FOLD-2").id).toBe(2);
      expect(store.find("fold-2").id).toBe(2);
      expect(store.find("2").id).toBe(2);
      expect(store.find(`${store.slug}#2`).id).toBe(2);
      expect(store.ref(store.find("1"))).toBe("FOLD-1");
      expect(store.key(store.find("1"))).toBe(`${store.slug}#1`);
      expect(() => store.find("OTHER-1")).toThrow(/isn't a task in/);
      expect(() => store.find("9")).toThrow(/No task FOLD-9/);
      expect(() => parseRef("nope")).toThrow(/isn't a task id/);
      store.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("ported view", () => {
  const identity = { key: "slug#1", prefix: "FOLD", ref: "FOLD-1", folder: "/repo/collie" };

  test("a todo task reads as To do, with nothing to answer and no report", () => {
    const view = viewTask({ identity, task: task(), now: 1_700_000_000_000 });
    expect(view.status).toBe("todo");
    expect(view.needs).toBeNull();
    expect(view.why).toBeNull();
    expect(view.status_text).toBe("To do");
    expect(view.report).toBeNull();
    expect(view.own_work).toBe(false);
    expect(view.live).toEqual([]);
    expect(view.subagents).toEqual([]);
    expect([view.key, view.ref, view.prefix, view.folder]).toEqual(["slug#1", "FOLD-1", "FOLD", "/repo/collie"]);
  });

  // What the projection reads from an agent's log: its question, its own work, its last words.
  const read: StatusReader = {
    askReason: () => "its question",
    ownWork: () => false,
    ownLine: () => null,
    lastWords: () => "its last words",
  };

  test("a running task with no agent left reads as Needs you: the agent stopped", () => {
    // Long started: past the starting window, so nothing says it is still starting.
    const projected = taskStatus(task({ state: "running", started_at: 1 }), [], 1_700_000_000_000, read);
    expect(projected).toEqual({ status: "needs", needs: "stopped", why: "Agent stopped" });
    expect(taskStatus(task({ state: "running", started_at: 1_700_000_000_000 }), [], 1_700_000_000_000, read))
      .toEqual({ status: "working", needs: null, why: null });
  });

  test("a running task whose agent works reads as Working; a ready one at work again says so", () => {
    const working = [{ address: "t1", status: { state: "working" }, foreground: { name: "claude" } }];
    expect(taskStatus(task({ state: "running", started_at: 1 }), working, 1_700_000_000_000, read)).toEqual({ status: "working", needs: null, why: null });
    expect(taskStatus(task({ state: "ready", ready_at: 1 }), working, 1_700_000_000_000, read)).toEqual({ status: "working", needs: null, why: "Working again" });
    const quiet = [{ address: "t1", status: { state: "idle" }, foreground: { name: "claude" } }];
    expect(taskStatus(task({ state: "ready", ready_at: 1 }), quiet, 1_700_000_000_000, read)).toEqual({ status: "ready", needs: null, why: null });
  });

  test("a status that reads an agent's log answers with what the log says", () => {
    const blocked = [{ address: "t1", status: { state: "blocked" }, foreground: { name: "claude" } }];
    expect(taskStatus(task({ state: "running" }), blocked, 1_700_000_000_000, read)).toEqual({ status: "needs", needs: "asks", why: "its question" });
    const quiet = [{ address: "t1", status: { state: "idle" }, foreground: { name: "claude" } }];
    expect(taskStatus(task({ state: "running", started_at: 1 }), quiet, 1_700_000_000_000, read)).toEqual({ status: "needs", needs: "reply", why: "its last words" });
  });

  test("a status line is cut at a word, and a time left is read as an agent writes it", () => {
    expect(fit("  Fixing   the two failing tests  ")).toBe("Fixing the two failing tests");
    expect(fit("A very long status line that goes past the limit")).toBe("A very long status line that goes past…");
    expect([parseLeft("5m"), parseLeft("90s"), parseLeft("1h30m"), parseLeft("2")]).toEqual([300_000, 90_000, 5_400_000, 120_000]);
    expect(() => parseLeft("soon")).toThrow(/--left takes a time/);
  });

  test("the estimated-time clock pauses while a task needs input and resumes after", () => {
    const running = task({ state: "running", progress: { text: "Working", at: 1_000, set: 1_000, left: 300_000 } });
    expect(progressClock(running, "needs", 5_000)).toBe(true);
    expect(running.progress.paused_at).toBe(5_000);
    expect(progressClock(running, "needs", 9_000)).toBe(false);
    expect(progressClock(running, "working", 9_000)).toBe(true);
    expect(running.progress.at).toBe(5_000);
    expect("paused_at" in running.progress).toBe(false);
  });

  test("a report exists only while a running task works or needs", () => {
    const running = task({ state: "running", progress: { text: "Working", at: 1_000, set: 1_000, done: 40, left: 300_000 } });
    expect(reportOf(running, "working", 61_000)).toEqual({ text: "Working", done: 40, left: 4, paused: false });
    expect(reportOf(running, "needs", 61_000)?.paused).toBe(true);
    expect(reportOf(task({ state: "todo" }), "todo", 61_000)).toBeNull();
  });
});

// A task's agents as herdr would answer: no terminals unless a case says so.
const hc = (terminals: Json[] = []): RuntimeRunner => async (_file, args) =>
  (args[0] === "ls" ? JSON.stringify({ terminals }) : "{}");

describe("ported show", () => {
  const seedTwo = (root: StoreRoot, folder: string, over: Json = {}): void => {
    seed(root, folder, {
      version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3,
      tasks: [task({ prompt: "Do it once" }), task({ id: 2, state: "done", done_at: 1_700_000_004_000, done_by: "human" })],
      ...over,
    });
  };

  test("a task reads with its ref, state, prompt and the Settings block a brief ends with", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedTwo(root, folder);
      const result = await showTask({ root, settings: {}, folder, ref: "1", now: 1_700_000_000_000, run: hc() });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect([result.view.ref, result.view.state, result.view.prompt]).toEqual(["FOLD-1", "todo", "Do it once"]);
      expect(result.view.settings.map((row: Json) => row.label)).toEqual(["Agent", "Proof"]);
      expect(result.view.settings[0].value).toEqual({ agent: "claude", model: null, effort: null });
      expect(result.view.live).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task is found by its ref and by its label key, and the list by its prefix", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedTwo(root, folder);
      const byRef = await showTask({ root, settings: {}, folder, ref: "FOLD-2", run: hc() });
      expect(byRef.ok && byRef.view.state).toBe("done");
      const byKey = await showTask({ root, settings: {}, folder, ref: `${slugOf(root, folder)}#2`, run: hc() });
      expect(byKey.ok && byKey.view.ref).toBe("FOLD-2");
      const byPrefix = await showTask({ root, settings: {}, ref: "FOLD-1", run: hc() });
      expect(byPrefix.ok && byPrefix.view.folder).toBe(folder);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task that is not there is refused the way the vendored command refuses it", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedTwo(root, folder);
      await expect(showTask({ root, settings: {}, folder, ref: "9", run: hc() })).rejects.toThrow(`No task FOLD-9 in ${folder}.`);
      await expect(showTask({ root, settings: {}, folder, ref: "OTHER-1", run: hc() })).rejects.toThrow(`OTHER-1 isn't a task in ${folder} (its tasks are FOLD-n).`);
      await expect(showTask({ root, settings: {}, folder, ref: "nope", run: hc() })).rejects.toThrow(`'nope' isn't a task id; use one like HAT-4 or 4.`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("what this port cannot show yet is declined", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedTwo(root, folder);
      const options = { root, settings: {}, folder, run: hc() };
      // --evidence is answered: a folder without git says so, with the delivery's words.
      const withEvidence = await showTask({ ...options, ref: "1", evidence: true });
      expect(withEvidence.ok).toBe(true);
      if (withEvidence.ok) {
        expect(withEvidence.view.evidence).toMatchObject({ git: false, commits: { count: 0, list: [] }, diff: null });
      }
      // A blocked agent is shown with why it waits: the tool call its log left open.
      const log = join(dir, "blocked.jsonl");
      writeFileSync(log, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "npm test" } }] } }) + "\n");
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
        state: "running", started_at: 1, agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1, log }],
      })] });
      const blocked = [{ address: "t1", state: "live", status: { state: "blocked" }, foreground: { name: "claude" }, labels: { "herdr.task": `${slugOf(root, folder)}#1` } }];
      const asked = await showTask({ ...options, ref: "1", run: hc(blocked) });
      expect(asked.ok).toBe(true);
      if (asked.ok) expect([asked.view.status, asked.view.needs, asked.view.why]).toEqual(["needs", "asks", "Run: npm test"]);
      // A queued todo is shown with why it waits: nothing it depends on, and room in its list.
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [
        task({ queued_at: 1_700_000_000_000, depends_on: ["FOLD-2"] }),
        task({ id: 2, state: "running", started_at: 1, agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1_700_000_000_000 }] }),
      ] });
      const queued = await showTask({ ...options, ref: "1" });
      expect(queued.ok).toBe(true);
      if (queued.ok) expect(queued.view.reason).toBe("after FOLD-2");
      // A list without a prefix takes one, and its running tasks' tabs are renamed to say so.
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", next: 2, tasks: [task()] });
      const renamed = await showTask({ ...options, ref: "1", window: noWindow });
      expect(renamed.ok).toBe(true);
      expect(listOf(root, folder).prefix).toBe("FOLD");
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ state: "running", started_at: 1 })] });
      // A live agent with a process: its session is looked for, and the task is shown either way.
      const withProcess = hc([{ address: "t1", state: "live", labels: { "herdr.task": `${slugOf(root, folder)}#1` }, foreground: { name: "claude", pid: 42 } }]);
      const shown = await showTask({ ...options, ref: "1", run: withProcess });
      expect(shown.ok).toBe(true);
      // No session file for that process, and no agent row to record it on: nothing is written.
      expect(listOf(root, folder).tasks[0].agents).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("ported edit", () => {
  const seedThree = (root: StoreRoot, folder: string): void => {
    seed(root, folder, {
      version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 4,
      tasks: [task({ prompt: "First brief" }), task({ id: 2, state: "done", done_at: 1_700_000_004_000 }), task({ id: 3 })],
    });
  };
  // The machine's room is not these tests' subject: it is always there, unless one says otherwise.
  const options = (root: StoreRoot, folder: string, over: Json = {}) => ({
    root, settings: {}, folder, ref: "1", flags: {}, now: 1_700_000_000_000, run: hc(),
    machineHold: () => null, ...over,
  });

  test("a task's prompt, title and notes change, and nothing is left to rename", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedThree(root, folder);
      const result = await editTask(options(root, folder, { flags: { prompt: "Updated brief", title: "Renamed", startNotes: "Read the brief" } }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect([result.view.title, result.view.prompt, result.view.start_notes]).toEqual(["Renamed", "Updated brief", "Read the brief"]);
      expect(result.view.rename).toEqual([]);
      const stored = listOf(root, folder).tasks[0];
      expect([stored.title, stored.prompt, stored.start_notes]).toEqual(["Renamed", "Updated brief", "Read the brief"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an empty note hands the task back to its folder's", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ start_notes: "mine" })] });
      const result = await editTask(options(root, folder, { flags: { startNotes: "" } }));
      expect(result.ok && "start_notes" in result.view).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a new agent choice is stamped, and a queued agent's argv follows it", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ queue: { argv: ["claude"], space: "alpha" } })] });
      const result = await editTask(options(root, folder, { flags: { model: "opus", effort: "high" } }));
      expect(result.ok && result.view.pick_at).toBe(1_700_000_000_000);
      expect(result.ok && result.view.queue.argv).toEqual(["claude", "--model", "opus", "--effort", "high", "--settings", '{"fastMode": false}']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("dependencies are set, refused when unknown, and refused when they loop", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedThree(root, folder);
      const set = await editTask(options(root, folder, { ref: "3", flags: { dependsOn: "1, 2" } }));
      expect(set.ok && set.view.depends_on).toEqual(["FOLD-1", "FOLD-2"]);
      await expect(editTask(options(root, folder, { ref: "3", flags: { dependsOn: "9" } }))).rejects.toThrow("No task FOLD-9 here.");
      await expect(editTask(options(root, folder, { ref: "3", flags: { dependsOn: "3" } }))).rejects.toThrow("That makes a loop: FOLD-3 would end up waiting for itself.");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("what an edit refuses says so, and nothing is written", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const unchanged = async (run: () => Promise<unknown>): Promise<void> => {
        const before = snapshot(root, folder);
        await run();
        expect(snapshot(root, folder)).toBe(before);
      };
      seedThree(root, folder);
      await unchanged(async () => {
        // A task that works in the folder itself has no branch to pick, and this folder is no repo
        // to work in a worktree of.
        await expect(editTask(options(root, folder, { flags: { base: "main" } }))).rejects.toThrow("--base is for tasks in a worktree");
        await expect(editTask(options(root, folder, { flags: { branch: "ABC-1" } }))).rejects.toThrow("--branch is for tasks in a worktree");
        await expect(editTask(options(root, folder, { flags: { worktree: true } }))).rejects.toThrow("Worktrees need a git repo.");
        await expect(editTask(options(root, folder, { flags: { at: "2026-01-01" } }))).rejects.toThrow(/Give a time of day too/);
      });
      // A task that has started cannot be scheduled, and where it works cannot change.
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ state: "running", started_at: 1 })] });
      await unchanged(async () => {
        await expect(editTask(options(root, folder, { flags: { in: "5m" } }))).rejects.toThrow("has already started; only a todo task can be scheduled.");
        await expect(editTask(options(root, folder, { flags: { here: true } }))).rejects.toThrow("Where a task works can only change before it starts.");
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an edit schedules a start, changes where a task works, and names its tabs", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedThree(root, folder);
      // --in schedules it; --at "" puts it back in To do.
      const later = await editTask(options(root, folder, { flags: { in: "5m" } }));
      expect(later.ok).toBe(true);
      expect(listOf(root, folder).tasks[0].scheduled_for).toBe(1_700_000_000_000 + 300_000);
      await editTask(options(root, folder, { flags: { at: "" } }));
      const back = listOf(root, folder).tasks[0];
      expect([back.scheduled_for, back.queue]).toEqual([undefined, undefined]);
      // --here says where it works; a todo in the folder already is.
      const here = await editTask(options(root, folder, { flags: { here: true } }));
      expect(here.ok && here.view.mode).toBe("here");
      // A new title names the tabs its live agents are in; with no window on this machine they are
      // left for the one that has it.
      const withTab = hc([{ address: "t1", state: "live", labels: { "herdr.task": `${slugOf(root, folder)}#1`, "herdr.tab": "tab1" } }]);
      const renamed = await editTask(options(root, folder, { flags: { title: "Renamed" }, run: withTab, window: noWindow }));
      expect(renamed.ok && renamed.view.rename).toEqual([{ tab: "tab1", name: "Driver@FOLD-1 Renamed" }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("ported add", () => {
  const options = (root: StoreRoot, folder: string, title: string, flags: Json = {}) => ({
    root, settings: {}, folder, title, flags: { here: true, ...flags }, now: 1_700_000_000_000, run: hc(),
  });

  test("a new task takes the next id, the list's prefix and the fields it was given", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const first = await addTask(options(root, folder, "  First task  ", { prompt: "Do it", space: "alpha", startNotes: "Read the brief" }));
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect([first.view.id, first.view.ref, first.view.title, first.view.prompt, first.view.mode]).toEqual([1, "FOLD-1", "First task", "Do it", "here"]);
      expect([first.view.state, first.view.space, first.view.start_notes]).toEqual(["todo", "alpha", "Read the brief"]);
      const second = await addTask(options(root, folder, "Second", { model: "opus", set: ["fast=true"] }));
      expect(second.ok && [second.view.id, second.view.ref, second.view.model, second.view.fast]).toEqual([2, "FOLD-2", "opus", true]);
      const stored = listOf(root, folder);
      expect([stored.prefix, stored.next, stored.tasks.length]).toEqual(["FOLD", 3, 2]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a dependency is set, and an unknown one refuses without writing the task", async () => {
    const { root, folder, dir } = sandbox();
    try {
      await addTask(options(root, folder, "First"));
      const dependent = await addTask(options(root, folder, "Second", { dependsOn: "1" }));
      expect(dependent.ok && dependent.view.depends_on).toEqual(["FOLD-1"]);
      const before = snapshot(root, folder);
      await expect(addTask(options(root, folder, "Third", { dependsOn: "9" }))).rejects.toThrow("No task FOLD-9 here.");
      // A task depends on tasks in its own list: one on another machine or list is refused.
      await expect(addTask(options(root, folder, "Third", { dependsOn: "vm:ABC-1" })))
        .rejects.toThrow("a task depends on tasks in its own list; vm:ABC-1 is on another machine or list");
      await expect(addTask(options(root, folder, "Third", { dependsOn: "OTHER-1" })))
        .rejects.toThrow("OTHER-1 is on another machine or list");
      expect(snapshot(root, folder)).toBe(before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("what add refuses says so, and no list is created", async () => {
    const { root, folder, dir } = sandbox();
    try {
      for (const flags of [{ base: "main" }, { branch: "ABC-1" }]) {
        expect((await addTask(options(root, folder, "Declined", flags))).ok).toBe(false);
      }
      await expect(addTask(options(root, folder, "Declined", { at: "2026-01-01" }))).rejects.toThrow(/Give a time of day too/);
      expect(existsSync(storePath(root, folder).path)).toBe(false);
      await expect(addTask(options(root, folder, "In a worktree", { worktree: true }))).rejects.toThrow("Worktrees need a git repo; this folder isn't one.");
      expect(existsSync(storePath(root, folder).path)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--at and --in schedule a start, and the queue it joins is its Space", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const scheduled = await addTask(options(root, folder, "Later", { in: "5m", space: "alpha" }));
      expect(scheduled.ok).toBe(true);
      if (!scheduled.ok) return;
      expect(scheduled.reason).toMatch(/^Starts /);
      const stored = listOf(root, folder).tasks[0];
      expect([stored.state, stored.scheduled_for, stored.queue]).toEqual(["todo", 1_700_000_000_000 + 300_000, { space: "alpha" }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("ported ready", () => {
  const running = (over: Json = {}): Json => task({
    state: "running", started_at: 1_700_000_000_000,
    agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1_700_000_000_000 }],
    progress: { text: "Working", at: 1_700_000_000_000, set: 1_700_000_000_000, done: 40, left: 300_000 },
    attention: "Something to look at",
    ...over,
  });
  const artifacts = (dir: string, folder: string, root: StoreRoot, items: Json[]): void => {
    const store = join(dir, "artifacts");
    mkdirSync(store, { recursive: true });
    writeArtifacts(root.db, store, folder, artifactSlug(root.db, store, folder, root.home).slug, items);
  };
  const proof = { id: "proof-1", title: "FOLD-1: delivery · Proof", task: "FOLD-1", files: ["recipe.json"], at: 1_700_000_000_000 };
  const options = (root: StoreRoot, folder: string, dir: string, flags: Json = {}) => ({
    root, settings: {}, folder, ref: "1", flags: { summary: "The harness records what a command does", details: "- Recorded\n- Checked", ...flags },
    artifactsDir: join(dir, "artifacts"), now: 1_700_000_000_000, run: hc(),
  });

  test("a running task becomes ready with its words, its proof and the turns its agents are on", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [running()] });
      artifacts(dir, folder, root, [proof, { id: "unbound", title: "Unbound · Proof", task: null, files: ["recipe.json"], at: 9999999999999 }]);
      const result = await readyTask(options(root, folder, dir));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect([result.view.state, result.view.summary, result.view.details]).toEqual(["ready", "The harness records what a command does", "- Recorded\n- Checked"]);
      expect(result.view.proof).toEqual({ id: "proof-1", title: "FOLD-1: delivery · Proof" });
      expect(result.view.ready_turns).toEqual({});
      expect([result.view.progress, result.view.attention, result.view.done_at, result.view.done_by]).toEqual([null, undefined, null, null]);
      expect(result.view.ready_at).toBe(1_700_000_000_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the turn an agent is on is kept, so work after ready reads as new work", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [running()] });
      artifacts(dir, folder, root, [proof]);
      const key = `${slugOf(root, folder)}#1`;
      const terminals = [{ address: "t1", state: "live", status: { state: "working" }, turn: 3, foreground: { name: "claude" }, labels: { "herdr.task": key } }];
      const result = await readyTask({ ...options(root, folder, dir), run: hc(terminals) });
      expect(result.ok && result.view.ready_turns).toEqual({ t1: 4 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--proof selects one, and a panel or an unknown id is refused", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [running()] });
      artifacts(dir, folder, root, [proof, { id: "panel", title: "FOLD-1: panel · Proof", task: "FOLD-1", files: ["main.js"], at: 2 }]);
      await expect(readyTask(options(root, folder, dir, { proof: "panel" }))).rejects.toThrow(/custom panel/);
      await expect(readyTask(options(root, folder, dir, { proof: "nope" }))).rejects.toThrow(/No artifact nope/);
      const chosen = await readyTask(options(root, folder, dir, { proof: "proof-1" }));
      expect(chosen.ok && chosen.view.proof.id).toBe("proof-1");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the words and the proof are refused before anything changes", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [running(), task({ id: 2 })] });
      artifacts(dir, folder, root, [proof]);
      const before = snapshot(root, folder);
      await expect(readyTask(options(root, folder, dir, { summary: "" }))).rejects.toThrow(/ready needs --summary/);
      await expect(readyTask(options(root, folder, dir, { details: "" }))).rejects.toThrow(/ready needs --details/);
      await expect(readyTask(options(root, folder, dir, { summary: "x".repeat(161) }))).rejects.toThrow(/161 characters/);
      await expect(readyTask({ ...options(root, folder, dir), ref: "2" })).rejects.toThrow(/FOLD-2 is todo; only a running task can become ready/);
      const noProof = sandbox();
      try {
        seed(noProof.root, noProof.folder, { version: 1, folder: noProof.folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [running()] });
        await expect(readyTask(options(noProof.root, noProof.folder, noProof.dir))).rejects.toThrow(/ready needs verifiable proof/);
        expect(listOf(noProof.root, noProof.folder).tasks[0].state).toBe("running");
      } finally { rmSync(noProof.dir, { recursive: true, force: true }); }
      expect(snapshot(root, folder)).toBe(before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("ported release and completion", () => {
  const seedStates = (root: StoreRoot, folder: string): void => {
    seed(root, folder, {
      version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 4,
      tasks: [
        task({ state: "ready", ready_at: 1_700_000_001_000, summary: "Delivered", details: "- checked", proof: { id: "p1", title: "P" }, ready_turns: { t1: 2 }, attention: "Look" }),
        task({ id: 2, state: "running", started_at: 1_700_000_000_000 }),
        task({ id: 3, state: "done", done_at: 1_700_000_002_000, done_by: "human" }),
      ],
    });
  };
  const terminalsFor = (root: StoreRoot, folder: string): Json[] => {
    const key = `${slugOf(root, folder)}#1`;
    return [
      { address: "t1", state: "live", status: { state: "idle" }, foreground: { name: "claude" }, labels: { "herdr.task": key, "herdr.role": "driver" } },
      { address: "t2", state: "live", parent: "t1", status: { state: "working" }, foreground: { name: "claude" }, labels: { "herdr.task": key, "herdr.role": "reviewer" } },
    ];
  };
  const recording = (terminals: Json[]): { run: RuntimeRunner; calls: string[][] } => {
    const calls: string[][] = [];
    const run: RuntimeRunner = async (_file, args) => {
      calls.push(args);
      return args[0] === "ls" ? JSON.stringify({ terminals }) : "{}";
    };
    return { run, calls };
  };

  test("release closes the helper and the agent, helpers first, and changes no facts", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedStates(root, folder);
      const { run, calls } = recording(terminalsFor(root, folder));
      const result = await releaseTask({ root, folder, ref: "1", run });
      expect(result).toEqual({ ref: "FOLD-1", released: ["t2", "t1"] });
      expect(calls.filter((call) => call[0] === "kill")).toEqual([["kill", "t2"], ["kill", "t1"]]);
      const stored = listOf(root, folder).tasks[0];
      expect([stored.state, stored.ready_turns]).toEqual(["ready", { t1: 2 }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("accept finalizes a ready task: its agents are closed and its facts are settled", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedStates(root, folder);
      const { run, calls } = recording(terminalsFor(root, folder));
      const result = await completeTask({ root, folder, ref: "1", kind: "accept", doneBy: "human", now: 1_700_000_005_000, run });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect([result.view.state, result.view.done_by, result.view.done_at]).toEqual(["done", "human", 1_700_000_005_000]);
      expect([result.view.ready_turns, result.view.attention, result.view.progress]).toEqual([undefined, undefined, null]);
      expect(calls.filter((call) => call[0] === "kill")).toEqual([["kill", "t2"], ["kill", "t1"]]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a running task cannot be accepted, and a done one cannot be done again", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedStates(root, folder);
      const { run } = recording([]);
      await expect(completeTask({ root, folder, ref: "2", kind: "accept", doneBy: "human", run }))
        .rejects.toThrow("FOLD-2 is running; only a ready task can be accepted.");
      await expect(completeTask({ root, folder, ref: "3", kind: "done", doneBy: "human", run }))
        .rejects.toThrow("FOLD-3 is already done.");
      expect(listOf(root, folder).tasks[1].state).toBe("running");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a worktree that cannot be inspected stops the completion", async () => {
    const { root, folder, dir } = sandbox();
    try {
      mkdirSync(join(dir, "not-a-repo"), { recursive: true });
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ state: "ready", worktree: join(dir, "not-a-repo") })] });
      const { run } = recording([]);
      await expect(completeTask({ root, folder, ref: "1", kind: "accept", doneBy: "human", run }))
        .rejects.toThrow(/Can't inspect .* before completion/);
      expect(listOf(root, folder).tasks[0].state).toBe("ready");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("ported start: what a start decides before an agent exists", () => {
  const NOW = new Date(2026, 11, 5, 10, 0, 0, 0).getTime();
  const seedStates = (root: StoreRoot, folder: string): void => {
    seed(root, folder, {
      version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 4,
      tasks: [
        task({ queued_at: 1_700_000_000_000, held: "why" }),
        task({ id: 2, state: "done", done_at: 1_700_000_002_000, done_by: "human" }),
        task({ id: 3, state: "running", started_at: 1_700_000_000_000 }),
      ],
    });
  };
  const machine = { entry: "collie", browserPath: null, shell: "/bin/sh", platform: "darwin", lowPriority: false, scope: null, memoryCap: null };
  const options = (root: StoreRoot, folder: string, over: Json = {}) => ({
    root, settings: {}, folder, ref: "1", flags: { at: "2030-01-02 09:00" }, now: NOW, run: hc(),
    templates: join(root.dir, "templates"), machine, ...over,
  });
  const stored = (root: StoreRoot, folder: string, id = 1): Json =>
    listOf(root, folder).tasks.find((item: Json) => item.id === id);

  test("a scheduled start keeps the moment and the plan it will run", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedStates(root, folder);
      const result = await startTask(options(root, folder));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const task1 = stored(root, folder);
      expect(task1.scheduled_for).toBe(new Date(2030, 0, 2, 9, 0, 0, 0).getTime());
      expect(task1.queue).toEqual({ argv: ["claude", "--settings", '{"fastMode": false}'], space: "alpha", parent: null });
      // What a queue wrote before the schedule is dropped: it waits for the moment now.
      expect([task1.queued_at, task1.held]).toEqual([undefined, undefined]);
      expect(result.reason).toBe(startsWords(task1.scheduled_for, NOW));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the plan carries the task's own agent, and --here / --worktree its mode", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ agent: "codex" })] });
      await startTask(options(root, folder, { flags: { at: "2030-01-02 09:00", here: true } }));
      expect([stored(root, folder).queue.argv, stored(root, folder).mode])
        .toEqual([["codex", "--no-daemon", "-c", 'service_tier="default"'], "here"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task that cannot be scheduled is refused, and nothing changes", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedStates(root, folder);
      await expect(startTask(options(root, folder, { ref: "2" })))
        .rejects.toThrow("FOLD-2 is done; only todo, running or ready tasks can start.");
      await expect(startTask(options(root, folder, { ref: "3" })))
        .rejects.toThrow("FOLD-3 has already started; only a todo task can be scheduled.");
      expect([stored(root, folder, 2).state, stored(root, folder, 3).scheduled_for]).toEqual(["done", undefined]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a bad moment is refused before the list is touched", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedStates(root, folder);
      await expect(startTask(options(root, folder, { flags: { at: "2020-01-02 09:00" } }))).rejects.toThrow(/has passed/);
      expect(stored(root, folder).scheduled_for).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a todo task started now launches its first agent", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ prompt: "Make it work" })] });
      const calls: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: [] });
        if (args[0] === "get") return JSON.stringify({ state: "gone" });
        if (args[0] === "run") return JSON.stringify({ address: "t1" });
        return "{}";
      };
      const result = await startTask(options(root, folder, { flags: { now: true }, run }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const launched = calls.find((call) => call[0] === "run")!;
      // The task's key, its Space and its CLI are on the terminal; the agent runs in the person's shell.
      expect(launched).toContain(`herdr.task=${slugOf(root, folder)}#1`);
      expect(launched).toContain("herdr.task.space=alpha");
      expect(launched).toContain("herdr.agent=claude");
      expect(launched).toContain("--no-parent");
      expect(launched.join(" ")).toContain("HERDR_BROWSER_TASK=");
      const stored1 = stored(root, folder);
      expect([stored1.state, stored1.agents.length, stored1.agents[0].address]).toEqual(["running", 1, "t1"]);
      expect(stored1.agents[0].argv[0]).toBe("claude");
      // The brief it started with names the task, and the role's template now exists.
      expect(launched.at(-1)).toContain("Your task, FOLD-1:");
      expect(existsSync(join(root.dir, "templates", "roles", "worker.md"))).toBe(true);
      expect(result.started).toEqual({ terminal: "t1", space: "alpha", parent: null, resumed: false });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a launch that fails leaves the list as it was, and says why", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task()] });
      const run: RuntimeRunner = async (_file, args) => {
        if (args[0] === "ls") return JSON.stringify({ terminals: [] });
        if (args[0] === "get") return JSON.stringify({ state: "gone" });
        if (args[0] === "run") throw new Error("hc run failed");
        return "{}";
      };
      await expect(startTask(options(root, folder, { flags: { now: true }, run }))).rejects.toThrow("hc run failed");
      expect(stored(root, folder).state).toBe("todo");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const launching = (): { run: RuntimeRunner; calls: string[][] } => {
    const calls: string[][] = [];
    const run: RuntimeRunner = async (_file, args) => {
      calls.push(args);
      if (args[0] === "ls") return JSON.stringify({ terminals: [] });
      if (args[0] === "get") return JSON.stringify({ state: "gone" });
      if (args[0] === "run") return JSON.stringify({ address: "t2" });
      return "{}";
    };
    return { run, calls };
  };
  const lastAgent = (over: Json = {}): Json => ({ address: "t1", agent: "claude", argv: ["claude"], at: 1_700_000_000_000, ...over });

  test("a running task starts again in its own session when it is the same agent", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ state: "running", started_at: 1, agents: [lastAgent({ session: "sess-1" })] })] });
      const { run, calls } = launching();
      const result = await startTask(options(root, folder, { flags: {}, run }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.started?.resumed).toBe(true);
      const launched = calls.find((call) => call[0] === "run")!;
      // The session is continued, and no handoff is written after it.
      expect(launched.join(" ")).toContain("--resume sess-1");
      expect(launched.join(" ")).not.toContain("You are taking over task");
      expect(stored(root, folder).agents.at(-1).resume).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("another agent takes over with a handoff, and a changed pick is not kept", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ state: "running", started_at: 1, pick_at: 2_000_000_000_000, agents: [lastAgent({ agent: "codex", argv: ["codex", "--no-daemon"], session: "sess-1" })] })] });
      const { run, calls } = launching();
      const result = await startTask(options(root, folder, { flags: {}, run }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.started?.resumed).toBe(false);
      const launched = calls.find((call) => call[0] === "run")!;
      expect(launched.join(" ")).toContain("You are taking over task FOLD-1");
      // The task's pick changed after that agent started: its argv is not reused.
      expect(launched.join(" ")).toContain("herdr.agent=claude");
      expect(stored(root, folder).agents.at(-1).resume).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a ready task goes back to work, and its delivery has to be made again", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
        state: "ready", started_at: 1, ready_at: 2, summary: "Delivered", details: "- checked", proof: { id: "p1", title: "P" },
        ready_turns: { t1: 2 }, agents: [lastAgent()],
      })] });
      const { run } = launching();
      const result = await startTask(options(root, folder, { flags: {}, run }));
      expect(result.ok).toBe(true);
      const now1 = stored(root, folder);
      expect([now1.state, now1.ready_at, now1.summary, now1.details, now1.proof, now1.ready_turns])
        .toEqual(["running", null, null, null, null, undefined]);
      expect(now1.back).toEqual({ at: NOW, why: "rework" });
      expect(now1.progress).toEqual({ text: "Working again", at: NOW, set: NOW, by: "herdr" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an agent at work is the recorded answer refusal; the others end when the new one starts", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#1`;
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ state: "running", started_at: 1, agents: [lastAgent()] })] });
      const working = [{ address: "t1", state: "live", labels: { "herdr.task": key }, foreground: { name: "claude" }, status: { state: "working" } }];
      const busy: RuntimeRunner = async (_file, args) => (args[0] === "ls" ? JSON.stringify({ terminals: working }) : args[0] === "get" ? JSON.stringify(working[0]) : "{}");
      // An agent at work on it is refused, in the vendored command's words.
      await expect(startTask(options(root, folder, { flags: {}, run: busy })))
        .rejects.toThrow("FOLD-1 is already running (t1). Use switch to replace it.");

      // An old agent that is no longer working is ended once the new one has started.
      const idle = [{ address: "t1", state: "live", labels: { "herdr.task": key }, foreground: { name: "zsh" }, status: { state: "idle" } }];
      const calls: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: idle });
        if (args[0] === "get") return args[1] === "t1" ? JSON.stringify(idle[0]) : JSON.stringify({ state: "gone" });
        if (args[0] === "run") return JSON.stringify({ address: "t2" });
        return "{}";
      };
      const result = await startTask(options(root, folder, { flags: {}, run }));
      expect(result.ok).toBe(true);
      expect(calls.filter((call) => call[0] === "kill")).toEqual([["kill", "t1"]]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // herdr's list, by the label it is asked for: a terminal belongs to the task its label names.
  const byLabel = (map: Record<string, Json[]>): RuntimeRunner => async (_file, args) => {
    if (args[0] !== "ls") return "{}";
    const index = args.indexOf("--label");
    const label = index >= 0 ? args[index + 1] : null;
    const key = label?.startsWith("herdr.task=") ? label.slice("herdr.task=".length) : null;
    return JSON.stringify({ terminals: (key && map[key]) || [] });
  };

  test("a todo task that must wait is queued with the reason, and the machine's room is the last question", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#2`;
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 4, tasks: [
        task({ depends_on: ["FOLD-2"] }),
        task({ id: 2, state: "running", started_at: 1, agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1_700_000_000_000 }] }),
        task({ id: 3 }),
      ] });
      const working = [{ address: "t1", state: "live", labels: { "herdr.task": key }, foreground: { name: "claude" }, status: { state: "working" } }];
      const run = byLabel({ [key]: working });
      const settings = { everywhere: { tasks: { max_running: 1 } } };

      const waiting = await startTask(options(root, folder, { flags: {}, run, settings }));
      expect(waiting.ok).toBe(true);
      if (waiting.ok) expect(waiting.reason).toBe("after FOLD-2");
      expect(stored(root, folder).queued_at).toBe(NOW);
      expect(stored(root, folder).queue).toEqual({ argv: ["claude", "--settings", '{"fastMode": false}'], space: "alpha", parent: null });

      // The list's concurrency holds the third task too.
      const third = await startTask(options(root, folder, { flags: {}, run, settings, ref: "3" }));
      expect(third.ok).toBe(true);
      if (third.ok) expect(third.reason).toBe("1 task is running here");

      // With room in the list, nothing in the list holds it: the machine's own room is the last
      // question, and here it has none, so it waits with that as the reason.
      const queuedAt = stored(root, folder, 3).queued_at;
      const held = await startTask(options(root, folder, {
        flags: {}, run, settings: {}, ref: "3", machineHold: () => "This computer's memory is 92% full",
      }));
      expect(held.ok).toBe(true);
      if (held.ok) expect(held.reason).toBe("This computer's memory is 92% full");
      expect(stored(root, folder, 3).queued_at).toBe(queuedAt);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a list at its concurrency limit says so", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#2`;
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [
        task(),
        task({ id: 2, state: "running", started_at: 1, agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1_700_000_000_000 }] }),
      ] });
      const working = [{ address: "t1", state: "live", labels: { "herdr.task": key }, foreground: { name: "claude" }, status: { state: "working" } }];
      const run = byLabel({ [key]: working });
      const result = await startTask(options(root, folder, { flags: {}, run, settings: { everywhere: { tasks: { max_running: 1 } } } }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.reason).toBe("1 task is running here");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--argv is the command line the task runs, and the plan says it is custom", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedStates(root, folder);
      const result = await startTask(options(root, folder, { flags: { at: "2030-01-02 09:00", argv: '["codex","--sandbox","read-only"]' } }));
      expect(result.ok).toBe(true);
      // Codex runs its commands outside hc without --no-daemon: the flag is added.
      expect(stored(root, folder).queue).toEqual({ argv: ["codex", "--sandbox", "read-only", "--no-daemon"], space: "alpha", parent: null, custom: true });
      await expect(startTask(options(root, folder, { flags: { at: "2030-01-02 09:00", argv: "not json" } })))
        .rejects.toThrow("--argv must be a JSON list");
      await expect(startTask(options(root, folder, { flags: { at: "2030-01-02 09:00", argv: "[]" } })))
        .rejects.toThrow("--argv must be a JSON list");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a todo task nothing in its list holds asks the machine, and starts when it has room", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task()] });
      const calls: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: [] });
        if (args[0] === "get") return JSON.stringify({ state: "gone" });
        if (args[0] === "run") return JSON.stringify({ address: "t1" });
        return "{}";
      };
      // The machine has no room: the task waits, with that as the reason.
      const held = await startTask(options(root, folder, { flags: {}, run, machineHold: () => "This computer's memory is 92% full" }));
      expect(held.ok).toBe(true);
      if (held.ok) expect(held.reason).toBe("This computer's memory is 92% full");
      expect(stored(root, folder).state).toBe("todo");

      // With room, and no --now needed: it starts.
      const started = await startTask(options(root, folder, { flags: {}, run, machineHold: () => null }));
      expect(started.ok).toBe(true);
      if (started.ok) expect(started.started?.terminal).toBe("t1");
      expect(stored(root, folder).state).toBe("running");
      // With no answer from the caller, the machine's own is the last question: the hold file
      // beside its store says memory is over 1%, which this machine is always over.
      writeFileSync(join(dirname(root.dir), "machine-hold.json"), JSON.stringify({ limits: { start_memory: 1 } }));
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task()] });
      const own = await startTask(options(root, folder, { flags: {}, run, machineHold: undefined }));
      expect(own.ok).toBe(true);
      if (own.ok) expect(own.reason).toMatch(/memory is \d+% full/);
      expect(stored(root, folder).state).toBe("todo");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--branch names a worktree task's branch, and refuses one that is taken", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const repo = mkdtempSync(join(tmpdir(), "collie-branch-"));
      const env = { ...process.env, GIT_AUTHOR_NAME: "C", GIT_AUTHOR_EMAIL: "c@example.com", GIT_AUTHOR_DATE: "2026-01-02T03:04:05+00:00", GIT_COMMITTER_NAME: "C", GIT_COMMITTER_EMAIL: "c@example.com", GIT_COMMITTER_DATE: "2026-01-02T03:04:05+00:00" };
      Bun.spawnSync(["git", "init", "-q", "-b", "main", repo], { env });
      writeFileSync(join(repo, "README.md"), "x\n");
      Bun.spawnSync(["git", "-C", repo, "add", "README.md"], { env });
      Bun.spawnSync(["git", "-C", repo, "commit", "-q", "-m", "first"], { env });
      seed(root, repo, { version: 1, folder: repo, kind: "repo", name: "repo", prefix: "FOLD", next: 3, tasks: [
        task({ mode: "worktree" }),
        task({ id: 2, mode: "worktree", branch: "ABC-2" }),
      ] });
      const result = await startTask(options(root, repo, { flags: { at: "2030-01-02 09:00", branch: "ABC-1" } }));
      expect(result.ok).toBe(true);
      expect(stored(root, repo).branch).toBe("ABC-1");
      // Another task's branch, and one the repo already has, are refused as they are.
      await expect(startTask(options(root, repo, { flags: { at: "2030-01-02 09:00", branch: "ABC-2" } })))
        .rejects.toThrow("Branch ABC-2: FOLD-2 already uses it. Pick another name.");
      await expect(startTask(options(root, repo, { flags: { at: "2030-01-02 09:00", branch: "main" } })))
        .rejects.toThrow("Branch main: a branch by that name is already here. Pick another name.");
      // A task that already has its worktree keeps the branch it is on.
      const made = task({ mode: "worktree", worktree: join(dir, "wt"), branch: "task/1-x" });
      seed(root, repo, { version: 1, folder: repo, kind: "repo", name: "repo", prefix: "FOLD", next: 2, tasks: [made] });
      await expect(startTask(options(root, repo, { flags: { at: "2030-01-02 09:00", branch: "ABC-9" } })))
        .rejects.toThrow("FOLD-1 already has its worktree on task/1-x; its branch can't change now.");
      rmSync(repo, { recursive: true, force: true });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("what this port does not answer goes back to the vendored command, with the list as it was", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedStates(root, folder);
      const before = snapshot(root, folder);
      // --at and --in together are the command line's own refusal; everything else is answered here.
      expect((await startTask(options(root, folder, { flags: { at: "2030-01-02 09:00", in: "6h" } }))).ok).toBe(false);
      // --branch is answered: a task that works in the folder itself cannot have one.
      await expect(startTask(options(root, folder, { flags: { at: "2030-01-02 09:00", branch: "ABC-1" } })))
        .rejects.toThrow("--branch is for tasks in a worktree; this one works in the folder itself.");
      // An agent at work on it is refused, not handed back.
      const live = [{ address: "t1", state: "live", labels: { "herdr.task": `${slugOf(root, folder)}#1` }, foreground: { name: "claude" } }];
      await expect(startTask(options(root, folder, { run: hc(live) }))).rejects.toThrow(/is already running/);
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ space: null })] });
      const noSpace = snapshot(root, folder);
      // A task with no Space to start in is refused, in the words the command this ports uses.
      await expect(startTask(options(root, folder))).rejects.toThrow("Which space? Pass --space <space id>.");
      expect(snapshot(root, folder)).toBe(noSpace);
      expect(before).toContain('"queued_at":1700000000000');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("a task's worktree", () => {
  const repo = (): { dir: string; main: string; worktrees: string } => {
    const dir = mkdtempSync(join(tmpdir(), "collie-worktree-"));
    const main = join(dir, "folder");
    const worktrees = join(dir, "worktrees");
    mkdirSync(main, { recursive: true });
    mkdirSync(worktrees, { recursive: true });
    const env = { ...process.env, GIT_AUTHOR_NAME: "C", GIT_AUTHOR_EMAIL: "c@example.com", GIT_AUTHOR_DATE: "2026-01-02T03:04:05+00:00", GIT_COMMITTER_NAME: "C", GIT_COMMITTER_EMAIL: "c@example.com", GIT_COMMITTER_DATE: "2026-01-02T03:04:05+00:00" };
    Bun.spawnSync(["git", "init", "-q", "-b", "main", main], { env });
    writeFileSync(join(main, "README.md"), "the folder\n");
    Bun.spawnSync(["git", "-C", main, "add", "README.md"], { env });
    Bun.spawnSync(["git", "-C", main, "commit", "-q", "-m", "first"], { env });
    return { dir, main, worktrees };
  };

  test("a task in the folder itself needs no git", () => {
    const { dir, main, worktrees } = repo();
    try {
      const task1 = task({ mode: "here" });
      expect(folderFor({ run: git, task: task1, main, kind: "folder", ref: "FOLD-1", settings: {}, worktreesRoot: worktrees })).toBe(main);
      expect(task1.worktree).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a worktree task gets its own branch, from the folder's base", () => {
    const { dir, main, worktrees } = repo();
    try {
      const task1 = task({ mode: "worktree", title: "Fix the login" });
      const path = folderFor({ run: git, task: task1, main, kind: "repo", ref: "FOLD-1", settings: {}, worktreesRoot: worktrees });
      expect(task1.branch).toBe("task/1-fix-the-login");
      expect(task1.base).toBe("main");
      expect(path).toBe(join(worktrees, "folder", "task-1-fix-the-login"));
      expect(existsSync(join(path, "README.md"))).toBe(true);
      expect(task1.start).toMatch(/^[0-9a-f]{40}$/);
      // A second start finds the worktree it already has.
      expect(folderFor({ run: git, task: task1, main, kind: "repo", ref: "FOLD-1", settings: {}, worktreesRoot: worktrees })).toBe(path);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a folder without git cannot have a worktree", () => {
    const { dir, main, worktrees } = repo();
    try {
      expect(() => folderFor({ run: git, task: task({ mode: "worktree" }), main, kind: "folder", ref: "FOLD-1", settings: {}, worktreesRoot: worktrees }))
        .toThrow("Worktrees need a git repo. Use --here.");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the folder's branch pattern names the branch, when it is one git allows", () => {
    const { dir, main } = repo();
    try {
      const task1 = task({ mode: "worktree", title: "Fix the login" });
      const settings = { everywhere: { tasks: { branch: "work/{key}-{slug}" } } };
      expect(branchFor({ run: git, main, task: task1, ref: "FOLD-1", settings })).toBe("work/FOLD-1-fix-the-login");
      // A pattern that cannot name a task's own branch falls back to the default.
      const broken = { everywhere: { tasks: { branch: "work/{nope}" } } };
      expect(branchFor({ run: git, main, task: task1, ref: "FOLD-1", settings: broken })).toBe("task/1-fix-the-login");
      // The task's own branch wins.
      expect(branchFor({ run: git, main, task: { ...task1, branch: "ABC-2137" }, ref: "FOLD-1", settings })).toBe("ABC-2137");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a branch pattern says why it can't be used", () => {
    expect(branchPatternProblem("")).toBeNull();
    expect(branchPatternProblem("task/{n}")).toBeNull();
    expect(branchPatternProblem("task/{slug}")).toBe("Put {n} or {key} in it, so each task's branch is its own.");
    expect(branchPatternProblem("task/{n}-{oops}")).toBe("Only {n}, {key} and {slug} can be filled in.");
    expect(branchPatternProblem("{n}/../x")).toBe("That isn't a name git allows for a branch.");
  });
});

describe("an agent's session", () => {
  const homeWith = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), "collie-session-"));
    for (const [name, text] of Object.entries(files)) {
      const path = join(dir, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    return dir;
  };

  test("Claude Code names its session for the process, and its log is under its project", async () => {
    const home = homeWith({
      ".claude/sessions/4242.json": JSON.stringify({ sessionId: "sess-1" }),
      ".claude/projects/-repo-collie/sess-1.jsonl": "{}\n",
    });
    try {
      // A pid whose process tree has no children: the file for the pid itself is read.
      expect(await sessionOf(4242, home)).toEqual({ session: "sess-1", log: join(home, ".claude", "projects", "-repo-collie", "sess-1.jsonl") });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("a process with no session file and no rollout has none", async () => {
    const home = homeWith({ ".claude/sessions/other.json": "{}" });
    try {
      expect(await sessionOf(999999, home)).toBeNull();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("omp and pi logs are found by the session recorded on the agent", () => {
    const home = homeWith({
      ".omp/agent/sessions/-repo-collie/2026-12-01_0199_sess-omp.jsonl": '{"type":"session","id":"sess-omp","cwd":"/repo/collie"}\n',
      ".omp/agent/sessions/--private-tmp-proj--/2026-12-01_0199_sess-omp-out.jsonl": '{"type":"session","id":"sess-omp-out","timestamp":"2026-12-01T10:00:00Z","cwd":"/private/tmp/proj"}\n{"type":"message","timestamp":"2026-12-01T10:00:01Z","message":{"role":"user","content":"COLL-1 do it"}}\n',
      ".pi/agent/sessions/--repo-collie--/2026-12-01_0199_sess-pi.jsonl": '{"type":"session","id":"sess-pi","cwd":"/repo/collie"}\n',
    });
    try {
      expect(findLog({ home, agent: { agent: "omp", session: "sess-omp" }, ref: "COLL-1", folders: ["/repo/collie"] }))
        .toBe(join(home, ".omp", "agent", "sessions", "-repo-collie", "2026-12-01_0199_sess-omp.jsonl"));
      // Herdr's app name for omp resolves to the same kind.
      expect(findLog({ home, agent: { agent: "oh-my-pi", session: "sess-omp" }, ref: "COLL-1", folders: ["/repo/collie"] }))
        .toBe(join(home, ".omp", "agent", "sessions", "-repo-collie", "2026-12-01_0199_sess-omp.jsonl"));
      expect(findLog({ home, agent: { agent: "pi", session: "sess-pi" }, ref: "COLL-1", folders: ["/repo/collie"] }))
        .toBe(join(home, ".pi", "agent", "sessions", "--repo-collie--", "2026-12-01_0199_sess-pi.jsonl"));
      // The argv's program names the kind when the record has no agent field.
      expect(findLog({ home, agent: { argv: ["/opt/homebrew/bin/pi", "--session-id", "sess-pi"], session: "sess-pi" }, ref: "COLL-1", folders: [] }))
        .toBe(join(home, ".pi", "agent", "sessions", "--repo-collie--", "2026-12-01_0199_sess-pi.jsonl"));
      // An omp session outside home lives in the absolute path between double dashes.
      expect(findLog({ home, agent: { agent: "omp", at: Date.parse("2026-12-01T09:00:00Z") }, ref: "COLL-1", folders: ["/private/tmp/proj"] }))
        .toBe(join(home, ".omp", "agent", "sessions", "--private-tmp-proj--", "2026-12-01_0199_sess-omp-out.jsonl"));
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("an open omp log's session id comes from its file name, and sidecar jsonl files are ignored", async () => {
    const log = "2026-12-01_0199_sess-omp.jsonl";
    const home = homeWith({
      [`.omp/agent/sessions/-repo-collie/${log}`]: '{"type":"session","id":"other-id","timestamp":"2026-12-01T10:00:00Z","cwd":"/repo/collie"}\n',
      ".omp/agent/sessions/-repo-collie/2026-12-01_0199_sess-omp/changes.jsonl": '{"type":"change","at":1}\n',
      ".omp/agent/sessions/-repo-collie/2026-12-01_0199_sess-omp/ServiceReview.jsonl": '{"type":"session","id":"sub-id","timestamp":"2026-12-01T10:00:00Z","cwd":"/repo/collie"}\n',
    });
    const bin = mkdtempSync(join(tmpdir(), "collie-lsof-"));
    const lsof = join(bin, "lsof");
    writeFileSync(lsof, `#!/bin/sh\nprintf 'n%s\\n' ${JSON.stringify(join(home, ".omp", "agent", "sessions", "-repo-collie", log))}\n`);
    chmodSync(lsof, 0o755);
    const before = process.env.PATH;
    process.env.PATH = `${bin}:${before}`;
    try {
      expect(await sessionOf(999998, home)).toEqual({ session: "sess-omp", log: join(home, ".omp", "agent", "sessions", "-repo-collie", log) });
      for (const sidecar of ["changes.jsonl", "ServiceReview.jsonl"]) {
        writeFileSync(lsof, `#!/bin/sh\nprintf 'n%s\\n' ${JSON.stringify(join(home, ".omp", "agent", "sessions", "-repo-collie", "2026-12-01_0199_sess-omp", sidecar))}\n`);
        expect(await sessionOf(999998, home)).toBeNull();
      }
    } finally {
      process.env.PATH = before;
      rmSync(bin, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the folder fallback only runs for a process confirmed as omp or pi", async () => {
    const log = "2026-12-01_0199_sess-omp.jsonl";
    const home = homeWith({
      [`.omp/agent/sessions/-repo-collie/${log}`]: '{"type":"session","id":"sess-omp","timestamp":"2026-12-01T10:00:00Z","cwd":"/repo/collie"}\n',
    });
    const bin = mkdtempSync(join(tmpdir(), "collie-ps-"));
    const ps = join(bin, "ps");
    writeFileSync(ps, `#!/bin/sh\ncase "$*" in\n  *"args="*) echo "$FAKE_PS_ARGS" ;;\n  *"lstart="*) echo "Mon Jan  1 00:00:00 2024" ;;\nesac\n`);
    writeFileSync(join(bin, "lsof"), `#!/bin/sh\ncase "$*" in *"-d cwd"*) printf 'n%s\\n' "/repo/collie" ;; esac\n`);
    writeFileSync(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
    for (const name of ["ps", "lsof", "pgrep"]) chmodSync(join(bin, name), 0o755);
    const before = process.env.PATH;
    const argsBefore = process.env.FAKE_PS_ARGS;
    process.env.PATH = `${bin}:${before}`;
    try {
      process.env.FAKE_PS_ARGS = "codex --no-daemon";
      expect(await sessionOf(999997, home)).toBeNull();
      process.env.FAKE_PS_ARGS = "claude --add-dir /Users/me/pi";
      expect(await sessionOf(999997, home)).toBeNull();
      process.env.FAKE_PS_ARGS = "codex --model pi";
      expect(await sessionOf(999997, home)).toBeNull();
      process.env.FAKE_PS_ARGS = "/opt/homebrew/bin/omp --model=x";
      expect(await sessionOf(999997, home)).toEqual({ session: "sess-omp", log: join(home, ".omp", "agent", "sessions", "-repo-collie", log) });
      const noCwd = homeWith({
        ".omp/agent/sessions/-repo-collie/2026-12-01_0199_nocwd.jsonl": '{"type":"session","id":"nocwd"}\n',
      });
      try {
        expect(await sessionOf(999997, noCwd)).toBeNull();
      } finally { rmSync(noCwd, { recursive: true, force: true }); }
    } finally {
      process.env.PATH = before;
      if (argsBefore === undefined) delete process.env.FAKE_PS_ARGS; else process.env.FAKE_PS_ARGS = argsBefore;
      rmSync(bin, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a live agent's session is recorded on its row, once", async () => {
    const { root, folder, dir } = sandbox();
    const home = homeWith({ ".claude/sessions/4242.json": JSON.stringify({ sessionId: "sess-1" }) });
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
        state: "running", started_at: 1, agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1 }],
      })] });
      const store = openStore(root, locate(root, folder));
      const task1 = store.find("1");
      const live = [{ address: "t1", state: "live", foreground: { name: "claude", pid: 4242 }, status: { state: "working" } }];
      let current = live[0];
      let gets = 0;
      const run: RuntimeRunner = async (_file, args) => {
        if (args[0] === "get") gets += 1;
        return args[0] === "get" ? JSON.stringify(current) : "{}";
      };
      await refreshSessions({ store, task: task1, live, run, home });
      expect([task1.agents[0].session, task1.agents[0].log]).toEqual(["sess-1", null]);
      // The list already detailed this terminal: refreshing its session does not ask herdr again.
      expect(gets).toBe(0);
      // A second pass sees the same session: nothing changes.
      const before = JSON.stringify(task1.agents);
      await refreshSessions({ store, task: task1, live, run, home });
      expect(JSON.stringify(task1.agents)).toBe(before);
      // An agent that is not running is left alone.
      const idle = [{ ...live[0], status: { state: "idle" }, foreground: { name: "zsh", pid: 4242 } }];
      current = idle[0];
      task1.agents[0].session = null;
      await refreshSessions({ store, task: task1, live: idle, run, home });
      expect(task1.agents[0].session).toBeNull();
      store.close(false);
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
  });
});

describe("the service's agent watch", () => {
  const NOW = new Date(2026, 11, 5, 10, 0, 0, 0).getTime();
  const machine = { entry: "collie", browserPath: null, shell: "/bin/sh", platform: "darwin", lowPriority: false, scope: null, memoryCap: null };
  const running = (address: string, over: Json = {}): Json => ({
    address, state: "live", foreground: { name: "claude" }, status: { state: "working" }, labels: {}, ...over,
  });
  const watch = (root: StoreRoot, folder: string, terminals: Record<string, Json | null>, over: Json = {}) => {
    const calls: string[][] = [];
    const run: RuntimeRunner = async (_file, args) => {
      calls.push(args);
      if (args[0] === "get") return JSON.stringify(terminals[args[1]] ?? { address: args[1], state: "gone" });
      if (args[0] === "ls") return JSON.stringify({ terminals: [] });
      if (args[0] === "run") return JSON.stringify({ address: `t${calls.filter((call) => call[0] === "run").length}` });
      return "{}";
    };
    return {
      calls,
      options: {
        root, settings: {}, run, now: NOW, home: join(root.dir, "home"), machine, templates: join(root.dir, "templates"),
        worktreesRoot: join(root.dir, "worktrees"), state: newWatchState(), folders: [folder], ...over,
      },
    };
  };
  const seedRunning = (root: StoreRoot, folder: string, agents: Json[], over: Json = {}): void => {
    seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
      state: "running", started_at: 1, agents, ...over,
    })] });
  };

  test("an agent whose terminal is gone is ended, once", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedRunning(root, folder, [{ address: "t1", agent: "claude", argv: ["claude"], at: 1 }]);
      const { options } = watch(root, folder, { t1: null });
      expect((await watchAgents(options)).ended).toEqual(["t1"]);
      expect(listOf(root, folder).tasks[0].agents[0].ended).toBe(NOW);
      // A second pass has nothing left to end.
      expect((await watchAgents(options)).ended).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a resume that never attached gets a fresh agent, and the old terminal ends", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedRunning(root, folder, [{ address: "t1", agent: "claude", argv: ["claude"], at: 1, session: "lost", resume: true }]);
      const { calls, options } = watch(root, folder, { t1: running("t1", { foreground: { name: "zsh" }, status: { state: "idle" } }) });
      // The first pass only notes that a shell is left; the second sees it has been one for a while.
      expect((await watchAgents(options)).recovered).toEqual([]);
      const second = await watchAgents({ ...options, now: NOW + 2000 });
      expect(second.recovered).toEqual(["t1"]);
      const agents = listOf(root, folder).tasks[0].agents;
      expect(agents).toHaveLength(2);
      expect([agents[0].resume_failed, agents[0].resume_failure, agents[0].ended]).toEqual([true, "Agent exited before the session resumed", NOW + 2000]);
      expect(agents[1].resume).toBeUndefined();
      expect(calls.filter((call) => call[0] === "kill")).toEqual([["kill", "t1"]]);
      expect(calls.some((call) => call[0] === "label" && call[2] === "herdr.recovery=pending")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an agent that never started is called out, and one that ran is not", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedRunning(root, folder, [
        { address: "t1", agent: "claude", argv: ["claude"], at: NOW - 20_000 },
        { address: "t2", agent: "claude", argv: ["claude"], at: NOW - 20_000, session: "sess-1" },
      ]);
      const shell = { foreground: { name: "zsh" }, status: { state: "idle" } };
      const { options } = watch(root, folder, { t1: running("t1", shell), t2: running("t2", shell) });
      expect((await watchAgents(options)).noted).toEqual(["t1"]);
      expect(listOf(root, folder).tasks[0].attention)
        .toBe("Agent failed to start; only its shell remains");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a running agent's session is recorded as it goes", async () => {
    const { root, folder, dir } = sandbox();
    const home = mkdtempSync(join(tmpdir(), "collie-watch-home-"));
    try {
      mkdirSync(join(home, ".claude", "sessions"), { recursive: true });
      writeFileSync(join(home, ".claude", "sessions", "4242.json"), JSON.stringify({ sessionId: "sess-9" }));
      seedRunning(root, folder, [{ address: "t1", agent: "claude", argv: ["claude"], at: 1 }]);
      const { options } = watch(root, folder, { t1: running("t1", { foreground: { name: "claude", pid: 4242 } }) }, { home });
      await watchAgents(options);
      expect(listOf(root, folder).tasks[0].agents[0].session).toBe("sess-9");
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
  });
});

describe("the tick's own pass", () => {
  const NOW = new Date(2026, 11, 5, 10, 0, 0, 0).getTime();
  const machine = { entry: "collie", browserPath: null, shell: "/bin/sh", platform: "darwin", lowPriority: false, scope: null, memoryCap: null };
  const tick = (root: StoreRoot, folder: string, over: Json = {}) => {
    const calls: string[][] = [];
    const run: RuntimeRunner = async (_file, args) => {
      calls.push(args);
      if (args[0] === "ls") return JSON.stringify({ terminals: [] });
      if (args[0] === "get") return JSON.stringify({ state: "gone" });
      if (args[0] === "run") return JSON.stringify({ address: `t${calls.filter((call) => call[0] === "run").length}` });
      return "{}";
    };
    return {
      calls,
      options: {
        root, settings: {}, now: NOW, run, home: join(root.dir, "home"), machine,
        templates: join(root.dir, "templates"), worktreesRoot: join(root.dir, "worktrees"),
        folders: [folder], machineHold: () => null, ...over,
      },
    };
  };

  test("a scheduled task that is due joins the queue", async () => {
    const { root, folder, dir } = sandbox();
    try {
      // It waits on a task that is still running, so joining the queue is all this pass does.
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [
        task({ scheduled_for: NOW - 1000, depends_on: ["FOLD-2"], queue: { argv: ["claude"], space: "alpha", parent: null } }),
        task({ id: 2, state: "running", started_at: 1 }),
      ] });
      const { options } = tick(root, folder);
      const result = await tickRunnable(options);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.report.due).toEqual(["FOLD-1"]);
      const stored1 = listOf(root, folder).tasks[0];
      expect([stored1.queued_at, stored1.scheduled_for]).toEqual([NOW - 1000, undefined]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a queued task starts while its list has room, and the machine's hold is recorded", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ queued_at: NOW - 5000, queue: { argv: ["claude"], space: "alpha", parent: null } })] });
      const { calls, options } = tick(root, folder);
      const result = await tickRunnable(options);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.report.started).toEqual([{ folder, id: 1, ref: "FOLD-1", terminal: "t1" }]);
      const stored1 = listOf(root, folder).tasks[0];
      expect([stored1.state, stored1.agents.length, stored1.held]).toEqual(["running", 1, undefined]);
      expect(calls.some((call) => call[0] === "run")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a machine with no room holds the task, and says why", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ queued_at: NOW - 5000, queue: { argv: ["claude"], space: "alpha", parent: null } })] });
      const { calls, options } = tick(root, folder, { machineHold: () => "This computer's memory is 92% full" });
      const result = await tickRunnable(options);
      expect(result.ok).toBe(true);
      const stored1 = listOf(root, folder).tasks[0];
      expect([stored1.state, stored1.held]).toEqual(["todo", "This computer's memory is 92% full"]);
      expect(calls.some((call) => call[0] === "run")).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a list at its limit, or a dependency that waits, leaves the task queued", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [
        task({ queued_at: NOW - 5000, held: "old", queue: { argv: ["claude"], space: "alpha", parent: null } }),
        task({ id: 2, state: "running", started_at: 1, agents: [{ address: "t9", agent: "claude", argv: ["claude"], at: NOW - 1000 }] }),
      ] });
      const { options } = tick(root, folder, { settings: { everywhere: { tasks: { max_running: 1 } } } });
      const result = await tickRunnable(options);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.report.started).toEqual([]);
      // A hold from an earlier pass is no longer true: nothing says why it waits now.
      expect(listOf(root, folder).tasks[0].held).toBeUndefined();

      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [
        task({ queued_at: NOW - 5000, depends_on: ["FOLD-2"], queue: { argv: ["claude"], space: "alpha", parent: null } }),
        task({ id: 2, state: "running", started_at: 1 }),
      ] });
      const waiting = await tickRunnable(tick(root, folder).options);
      expect(waiting.ok).toBe(true);
      if (waiting.ok) expect(waiting.report.started).toEqual([]);
      const queued = listOf(root, folder).tasks[0];
      expect([queued.state, queued.queued_at]).toEqual(["todo", NOW - 5000]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a todo that depends on an accepted task starts on the next pass, with no start command", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [
        task({ id: 1, state: "ready", started_at: 1, ready_at: 2 }),
        task({ id: 2, depends_on: ["FOLD-1"] }),
      ] });
      const { calls, options } = tick(root, folder);
      await completeTask({ root, folder, ref: "1", kind: "accept", doneBy: "human", now: NOW, run: options.run });
      const result = await tickRunnable(options);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.report.started).toEqual([{ folder, id: 2, ref: "FOLD-2", terminal: "t1" }]);
      const stored2 = listOf(root, folder).tasks[1];
      expect([stored2.state, stored2.agents.length, stored2.queued_at]).toEqual(["running", 1, undefined]);
      expect(calls.some((call) => call[0] === "run")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task with several dependencies starts only once every one of them is done", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 4, tasks: [
        task({ id: 1, state: "ready", started_at: 1, ready_at: 2 }),
        task({ id: 2, state: "ready", started_at: 1, ready_at: 2 }),
        task({ id: 3, depends_on: ["FOLD-1", "FOLD-2"] }),
      ] });
      const { options } = tick(root, folder);
      await completeTask({ root, folder, ref: "1", kind: "accept", doneBy: "human", now: NOW, run: options.run });
      const first = await tickRunnable(options);
      expect(first.ok).toBe(true);
      if (first.ok) expect(first.report.started).toEqual([]);
      expect(listOf(root, folder).tasks[2].state).toBe("todo");

      await completeTask({ root, folder, ref: "2", kind: "done", doneBy: "human", now: NOW, run: options.run });
      const second = await tickRunnable(options);
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.report.started).toEqual([{ folder, id: 3, ref: "FOLD-3", terminal: "t1" }]);
      const stored3 = listOf(root, folder).tasks[2];
      expect([stored3.state, stored3.agents.length]).toEqual(["running", 1]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a plain todo with no dependencies is left alone by the pass", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task()] });
      const { calls, options } = tick(root, folder);
      const result = await tickRunnable(options);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.report.started).toEqual([]);
      expect(listOf(root, folder).tasks[0].state).toBe("todo");
      expect(calls.some((call) => call[0] === "run")).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an explicitly queued task starts before an auto-started dependent, and the list limit holds it", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 4, tasks: [
        task({ id: 1, state: "ready", started_at: 1, ready_at: 2 }),
        task({ id: 2, queued_at: NOW - 5000, queue: { argv: ["claude"], space: "alpha", parent: null } }),
        task({ id: 3, depends_on: ["FOLD-1"] }),
      ] });
      const { options } = tick(root, folder, { settings: { everywhere: { tasks: { max_running: 1 } } } });
      await completeTask({ root, folder, ref: "1", kind: "accept", doneBy: "human", now: NOW, run: options.run });
      const first = await tickRunnable(options);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.report.started.map((item: Json) => item.ref)).toEqual(["FOLD-2"]);
      expect(listOf(root, folder).tasks[2].state).toBe("todo");

      const second = await tickRunnable({ ...options, settings: { everywhere: { tasks: { max_running: 2 } } } });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.report.started.map((item: Json) => item.ref)).toEqual(["FOLD-3"]);
      expect(listOf(root, folder).tasks[2].state).toBe("running");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("explicitly queued tasks keep their FIFO order ahead of auto-started dependents", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 5, tasks: [
        task({ id: 1, state: "ready", started_at: 1, ready_at: 2 }),
        task({ id: 2, queued_at: NOW - 5000, queue: { argv: ["claude"], space: "alpha", parent: null } }),
        task({ id: 3, queued_at: NOW - 1000, queue: { argv: ["claude"], space: "alpha", parent: null } }),
        task({ id: 4, depends_on: ["FOLD-1"] }),
      ] });
      const { options } = tick(root, folder, { settings: { everywhere: { tasks: { max_running: 1 } } } });
      await completeTask({ root, folder, ref: "1", kind: "accept", doneBy: "human", now: NOW, run: options.run });
      const first = await tickRunnable(options);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.report.started.map((item: Json) => item.ref)).toEqual(["FOLD-2"]);

      const second = await tickRunnable({ ...options, settings: { everywhere: { tasks: { max_running: 2 } } } });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.report.started.map((item: Json) => item.ref)).toEqual(["FOLD-3"]);

      const third = await tickRunnable({ ...options, settings: { everywhere: { tasks: { max_running: 3 } } } });
      expect(third.ok).toBe(true);
      if (!third.ok) return;
      expect(third.report.started.map((item: Json) => item.ref)).toEqual(["FOLD-4"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a dependent todo waits for the machine's room and starts once it has it", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [
        task({ id: 1, state: "ready", started_at: 1, ready_at: 2 }),
        task({ id: 2, depends_on: ["FOLD-1"] }),
      ] });
      const { options } = tick(root, folder, { machineHold: () => "This computer's memory is 92% full" });
      await completeTask({ root, folder, ref: "1", kind: "accept", doneBy: "human", now: NOW, run: options.run });
      const held = await tickRunnable(options);
      expect(held.ok).toBe(true);
      if (held.ok) expect(held.report.started).toEqual([]);
      const waiting = listOf(root, folder).tasks[1];
      expect([waiting.state, waiting.held]).toEqual(["todo", "This computer's memory is 92% full"]);

      const started = await tickRunnable({ ...options, machineHold: () => null });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      expect(started.report.started.map((item: Json) => item.ref)).toEqual(["FOLD-2"]);
      const running = listOf(root, folder).tasks[1];
      expect([running.state, running.held]).toEqual(["running", undefined]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a dependent with no space to start in says so on the task, and the pass goes on", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 4, tasks: [
        task({ id: 1, state: "ready", started_at: 1, ready_at: 2 }),
        task({ id: 2, space: null, depends_on: ["FOLD-1"] }),
        task({ id: 3, depends_on: ["FOLD-1"] }),
      ] });
      const { options } = tick(root, folder);
      await completeTask({ root, folder, ref: "1", kind: "accept", doneBy: "human", now: NOW, run: options.run });
      const result = await tickRunnable(options);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.report.started.map((item: Json) => item.ref)).toEqual(["FOLD-3"]);
      const failed = listOf(root, folder).tasks[1];
      expect([failed.state, failed.attention]).toEqual(["todo", "Couldn't start: Which space? Pass --space <space id>."]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task queued by an explicit start keeps its reason and waits through the pass", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [
        task({ depends_on: ["FOLD-2"] }),
        task({ id: 2, state: "running", started_at: NOW - 1000, agents: [{ address: "t9", agent: "claude", argv: ["claude"], at: NOW - 1000 }] }),
      ] });
      const { options } = tick(root, folder);
      const queued = await startTask({ ...options, folder, ref: "1", flags: {} });
      expect(queued.ok).toBe(true);
      if (!queued.ok) return;
      expect(queued.reason).toBe("after FOLD-2");
      const before = listOf(root, folder).tasks[0];
      expect([before.state, before.queued_at]).toEqual(["todo", NOW]);

      const result = await tickRunnable(options);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.report.started).toEqual([]);
      const after = listOf(root, folder).tasks[0];
      expect([after.state, after.queued_at]).toEqual(["todo", NOW]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a dependency on another machine is asked there, and its answer kept for a minute", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ queued_at: NOW - 5000, depends_on: ["vm:ABC-1"], queue: { argv: ["claude"], space: "alpha", parent: null } })] });
      const asked: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        asked.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: [] });
        if (args[0] === "get") return JSON.stringify({ state: "gone" });
        // The dependency is still running over there, so this task keeps waiting.
        if (args[0] === "exec") return JSON.stringify({ state: "running" });
        if (args[0] === "run") return JSON.stringify({ address: "t1" });
        return "{}";
      };
      const { options } = tick(root, folder, { run });
      const first = await tickRunnable(options);
      expect(first.ok).toBe(true);
      if (first.ok) expect(first.report.started).toEqual([]);
      expect(asked.some((call) => call[0] === "exec" && call.includes("--on") && call.includes("vm"))).toBe(true);
      // The answer is kept: a second pass a moment later does not ask again.
      const before = asked.filter((call) => call[0] === "exec").length;
      await tickRunnable({ ...options, now: NOW + 1000 });
      expect(asked.filter((call) => call[0] === "exec").length).toBe(before);
      // A minute later it asks again.
      await tickRunnable({ ...options, now: NOW + 61_000 });
      expect(asked.filter((call) => call[0] === "exec").length).toBe(before + 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the machine's room is its own answer, and a dependency it cannot ask waits", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ queued_at: NOW - 5000, queue: { argv: ["claude"], space: "alpha", parent: null } })] });
      // With no answer from the caller, the hold file beside the store is the machine's own: its
      // memory is over 1%, which this machine is always over, so nothing starts.
      writeFileSync(join(dirname(root.dir), "machine-hold.json"), JSON.stringify({ limits: { start_memory: 1 } }));
      const held = await tickRunnable(tick(root, folder, { machineHold: null }).options);
      expect(held.ok).toBe(true);
      if (held.ok) expect(held.report.started).toEqual([]);
      // A dependency on another machine that cannot be asked: it is unknown, so the task waits.
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ queued_at: NOW - 5000, depends_on: ["vm:ABC-1"], queue: { argv: ["claude"], space: "alpha", parent: null } })] });
      const foreign = await tickRunnable(tick(root, folder).options);
      expect(foreign.ok).toBe(true);
      if (foreign.ok) expect(foreign.report.started).toEqual([]);
      expect(listOf(root, folder).tasks[0].state).toBe("todo");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("whether this machine has room", () => {
  const sample = (over: Json = {}): Json => ({ cores: 8, load: 1, cpu: 12.5, memory: 40, disk: 30, ...over });

  test("the limits are Settings' for this machine over the defaults", () => {
    expect(holdLimits()).toEqual({ start_load: 1.0, start_memory: 80, start_disk: 90 });
    expect(holdLimits({ start_memory: null, start_disk: 70 })).toEqual({ start_load: 1.0, start_memory: null, start_disk: 70 });
    expect(machineLimits({ everywhere: { machine: { start_memory: 70 } }, machines: { local: { machine: { start_memory: 60 } } } })).toEqual({ start_memory: 60 });
  });

  test("a machine with room says nothing; one without says why", () => {
    expect(holdReason(sample())).toBeNull();
    expect(holdReason(sample({ memory: 92 }))).toBe("memory is 92% full");
    expect(holdReason(sample({ load: 12, cpu: 150 }))).toBe("CPU is 150% busy");
    expect(holdReason(sample({ disk: 95 }))).toBe("disk is 95% full");
    // A limit turned off never holds.
    expect(holdReason(sample({ memory: 92 }), { start_memory: null })).toBeNull();
  });

  test("this machine can be sampled", () => {
    const now = sampleMachine(process.env.HOME ?? "/tmp", 1_700_000_000_000);
    expect(now.cores).toBeGreaterThan(0);
    expect(now.memory).toBeGreaterThanOrEqual(0);
    expect(now.memory).toBeLessThanOrEqual(100);
    expect(now.disk).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(now.disks)).toBe(true);
  });
});

describe("a list that just got its prefix", () => {
  test("its running tasks' tabs are renamed, keeping a name someone gave", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#1`;
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", next: 2, tasks: [task({ state: "running", started_at: 1 })] });
      // The list as an older Collie left it: no prefix yet, so opening it is what gives it one.
      root.db.run("UPDATE task_lists SET prefix = '' WHERE slug = ?", storePath(root, folder).slug);
      const live = [{ address: "t1", state: "live", labels: { "herdr.task": key, "herdr.tab": "tab-7" }, foreground: { name: "claude" } }];
      const run: RuntimeRunner = async (_file, args) => (args[0] === "ls" ? JSON.stringify({ terminals: live }) : args[0] === "get" ? JSON.stringify(live[0]) : "{}");
      const renamed: [string, string][] = [];
      const window = {
        has: () => true,
        tabs: () => new Map([["tab-7", "HAT-4 Fix the login"]]),
        rename: (tab: string, name: string) => { renamed.push([tab, name]); return true; },
      };
      const result = await showTask({ root, settings: {}, folder, ref: "1", run, window });
      expect(result.ok).toBe(true);
      // The tab kept its own words; only the old id in front was swapped for the new one.
      expect(renamed).toEqual([["tab-7", "Driver@FOLD-1 Fix the login"]]);
      // Without a window nothing is renamed, and the pairs are left for the machine that has one.
      const left = await retagTabs({ store: openStore(root, locate(root, folder), false), run, window: noWindow });
      expect(left).toEqual([{ tab: "tab-7", name: "Driver@FOLD-1 First" }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("what an Accept card shows", () => {
  const repo = (): { dir: string; main: string } => {
    const dir = mkdtempSync(join(tmpdir(), "collie-evidence-"));
    const main = join(dir, "folder");
    mkdirSync(main, { recursive: true });
    const env = { ...process.env, GIT_AUTHOR_NAME: "C", GIT_AUTHOR_EMAIL: "c@example.com", GIT_AUTHOR_DATE: "2026-01-02T03:04:05+00:00", GIT_COMMITTER_NAME: "C", GIT_COMMITTER_EMAIL: "c@example.com", GIT_COMMITTER_DATE: "2026-01-02T03:04:05+00:00" };
    Bun.spawnSync(["git", "init", "-q", "-b", "main", main], { env });
    writeFileSync(join(main, "a.txt"), "one\n");
    Bun.spawnSync(["git", "-C", main, "add", "a.txt"], { env });
    Bun.spawnSync(["git", "-C", main, "commit", "-q", "-m", "first"], { env });
    return { dir, main };
  };

  test("a worktree task's card is its branch past its base", async () => {
    const { dir, main } = repo();
    const root = scratchRoot(dir);
    mkdirSync(root.dir, { recursive: true });
    try {
      const env = { ...process.env, GIT_AUTHOR_NAME: "C", GIT_AUTHOR_EMAIL: "c@example.com", GIT_AUTHOR_DATE: "2026-01-02T03:04:05+00:00", GIT_COMMITTER_NAME: "C", GIT_COMMITTER_EMAIL: "c@example.com", GIT_COMMITTER_DATE: "2026-01-02T03:04:05+00:00" };
      Bun.spawnSync(["git", "-C", main, "checkout", "-q", "-b", "task/1-x"], { env });
      writeFileSync(join(main, "a.txt"), "one\ntwo\n");
      writeFileSync(join(main, "b.txt"), "new\n");
      Bun.spawnSync(["git", "-C", main, "add", "a.txt", "b.txt"], { env });
      Bun.spawnSync(["git", "-C", main, "commit", "-q", "-m", "the work"], { env });
      seed(root, main, { version: 1, folder: main, kind: "repo", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
        mode: "worktree", branch: "task/1-x", base: "main", summary: "Delivered", details: "- checked",
      })] });
      const shown = await showTask({ root, settings: {}, folder: main, ref: "1", evidence: true, run: hc() });
      expect(shown.ok).toBe(true);
      if (!shown.ok) return;
      const evidence = shown.view.evidence;
      expect([evidence.git, evidence.scope]).toEqual([true, "task/1-x into main"]);
      expect(evidence.commits.count).toBe(1);
      expect(evidence.commits.list[0].subject).toBe("the work");
      expect(evidence.diff).toMatchObject({ files: 2, added: 2, removed: 0 });
      expect([evidence.summary, evidence.details]).toEqual(["Delivered", "- checked"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task in the folder itself shows the commits made while it worked", async () => {
    const { dir, main } = repo();
    const root = scratchRoot(dir);
    mkdirSync(root.dir, { recursive: true });
    try {
      seed(root, main, { version: 1, folder: main, kind: "repo", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
        state: "ready", started_at: Date.now() - 60_000, ready_at: Date.now() - 30_000,
      })] });
      const shown = await showTask({ root, settings: {}, folder: main, ref: "1", evidence: true, run: hc() });
      expect(shown.ok).toBe(true);
      if (!shown.ok) return;
      expect(shown.view.evidence.scope).toBe("committed here while it worked");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an evidence git timeout fails instead of looking like an empty card", () => {
    const { dir, main } = repo();
    try {
      const store = { loc: { folder: main, kind: "repo" }, ref: () => "FOLD-1" } as any;
      const timedOut = () => ({ ok: false, out: "", err: "timed out", timedOut: true });
      expect(() => evidenceOf({
        store, task: { mode: "here", branch: null, started_at: 1, ready_at: 2 }, root: scratchRoot(dir), run: timedOut,
      })).toThrow(/timed out/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the commands a person runs on a list", () => {
  const machine = { entry: "collie", browserPath: null, shell: "/bin/sh", platform: "darwin", lowPriority: false, scope: null, memoryCap: null };

  test("rm takes a task out of its list, and nothing waits for it any more", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [
        task({ worktree: join(dir, "gone") }),
        task({ id: 2, depends_on: ["FOLD-1", "FOLD-3"] }),
      ] });
      const result = await rmTask({ root, folder, ref: "1", run: hc() });
      expect(result.ok).toBe(true);
      const stored = listOf(root, folder);
      expect(stored.tasks.map((item: Json) => item.id)).toEqual([2]);
      expect(stored.tasks[0].depends_on).toEqual(["FOLD-3"]);
      // Its worktree is left where it is; the note says so.
      if (result.ok) expect(result.note).toBe("");
      await expect(rmTask({ root, folder, ref: "9", run: hc() })).rejects.toThrow(/No task FOLD-9/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("config says what a list is, and --prefix renames it when the name is free", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task()] });
      const read = await configTask({ root, settings: {}, folder, run: hc() });
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.view).toMatchObject({ prefix: "FOLD", max_running: 10, worktrees: false, rename: [] });

      const renamed = await configTask({ root, settings: {}, folder, prefix: "hat", run: hc(), window: noWindow });
      expect(renamed.ok).toBe(true);
      expect(listOf(root, folder).prefix).toBe("HAT");
      await expect(configTask({ root, settings: {}, folder, prefix: "TOOLONG", run: hc() }))
        .rejects.toThrow("A prefix is 2 to 5 letters, like HAT.");
      // A prefix another list already has is refused.
      const other = realpathSync(mkdirSync(join(dir, "elsewhere"), { recursive: true }));
      seedList(root, other, { folder: other, prefix: "HAT", tasks: [] });
      await expect(configTask({ root, settings: {}, folder, prefix: "HAT", run: hc() }))
        .rejects.toThrow(`HAT is taken by ${other}.`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("switch gives a running task another agent and ends the one at work", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#1`;
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
        state: "running", started_at: 1, agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1, session: "sess-1" }],
      })] });
      const live = [{ address: "t1", state: "live", labels: { "herdr.task": key, "herdr.task.space": "alpha" }, foreground: { name: "claude" }, status: { state: "working" } }];
      const calls: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: live });
        if (args[0] === "get") return args[1] === "t1" ? JSON.stringify(live[0]) : JSON.stringify({ state: "gone" });
        if (args[0] === "run") return JSON.stringify({ address: "t2" });
        return "{}";
      };
      const result = await switchTask({
        root, settings: {}, folder, ref: "1", run, machine, templates: join(root.dir, "templates"),
        worktreesRoot: join(root.dir, "worktrees"), home: join(root.dir, "home"),
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // The same agent with its session: it resumes, and the old terminal ends.
      expect(result.started).toMatchObject({ terminal: "t2", space: "alpha", resumed: true });
      expect(result.ended).toEqual(["t1"]);
      expect(calls.filter((call) => call[0] === "kill")).toEqual([["kill", "t1"]]);
      const stored1 = listOf(root, folder).tasks[0];
      expect(stored1.agents).toHaveLength(2);
      expect(stored1.agents[1].resume).toBe(true);

      // A todo task cannot switch agents.
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task()] });
      await expect(switchTask({
        root, settings: {}, folder, ref: "1", run, machine, templates: join(root.dir, "templates"),
        worktreesRoot: join(root.dir, "worktrees"), home: join(root.dir, "home"),
      })).rejects.toThrow("FOLD-1 is todo; only running or ready tasks can switch agents.");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the tick's passes over finished work", () => {
  const NOW = new Date(2026, 11, 5, 10, 0, 0, 0).getTime();
  const pass = (root: StoreRoot, folder: string, terminals: Record<string, Json>, over: Json = {}) => {
    const calls: { args: string[]; env?: Json; unset?: string[] }[] = [];
    const run: RuntimeRunner = async (_file, args, options) => {
      calls.push({ args, ...(options?.env ? { env: options.env } : {}), ...(options?.unset ? { unset: options.unset } : {}) });
      if (args[0] === "ls") {
        // hc ls --label <name>=<value> lists only the terminals that carry it.
        const at = args.indexOf("--label");
        const wanted = at >= 0 ? args[at + 1] : null;
        const [name, value] = wanted ? wanted.split("=") : [null, null];
        const listed = Object.values(terminals).filter((terminal) => !name || (terminal.labels ?? {})[name] === value);
        return JSON.stringify({ terminals: listed });
      }
      if (args[0] === "get") return JSON.stringify(terminals[args[1]] ?? { address: args[1], state: "gone" });
      return "{}";
    };
    return {
      calls,
      options: { root, settings: {}, now: NOW, run, home: join(root.dir, "home"), ...over },
    };
  };
  const agent = (address: string, over: Json = {}): Json => ({
    address, state: "live", foreground: { name: "claude" }, status: { state: "idle" },
    labels: { "herdr.task": "{{key}}", ...(over.labels ?? {}) }, parent: "t9", ...over,
  });
  const seedDone = (root: StoreRoot, folder: string, over: Json = {}): void => {
    seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
      state: "done", started_at: 1, done_at: NOW - 120_000, done_by: "human",
      agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1 }], ...over,
    })] });
  };

  test("a Done task's idle agents end, asked as their parent", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#1`;
      seedDone(root, folder);
      const terminal = { ...agent("t1"), labels: { "herdr.task": key } };
      const { calls, options } = pass(root, folder, { t1: terminal });
      const ended = await endDonePass(options);
      expect(ended).toEqual(["t1"]);
      // Ended as its parent, so no "exited" note is typed into the Assistant; then removed.
      expect(calls.filter((call) => call.args[0] === "kill")).toEqual([{ args: ["kill", "t1"], env: { HC_TERMINAL_ID: "t9" }, unset: ["HC_TERMINAL_ID"] }]);
      expect(calls.some((call) => call.args[0] === "rm" && call.args[1] === "t1")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a Done task keeps an agent that is still working, and one within its grace", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#1`;
      seedDone(root, folder);
      const working = { ...agent("t1", { status: { state: "working" } }), labels: { "herdr.task": key } };
      expect(await endDonePass(pass(root, folder, { t1: working }).options)).toEqual([]);
      // A assistant, and the terminal that asked, are never ended.
      const assistant = { ...agent("t2", { labels: { "herdr.task": key, "herdr.role": "assistant" } }) };
      expect(await endDonePass(pass(root, folder, { t2: assistant }).options)).toEqual([]);
      // A task that only just became Done waits for its news to go out first.
      seedDone(root, folder, { done_at: NOW - 1000 });
      expect(await endDonePass(pass(root, folder, { t1: working }).options)).toEqual([]);
      // Nothing left of it: the pass says so, once.
      seedDone(root, folder);
      await endDonePass(pass(root, folder, {}).options);
      expect(listOf(root, folder).tasks[0].ended_at).toBe(NOW);
      expect(await endDonePass(pass(root, folder, {}).options)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an ended agent's log is looked for once, by its session when it has one", async () => {
    const { root, folder, dir } = sandbox();
    const home = mkdtempSync(join(tmpdir(), "collie-lost-"));
    try {
      mkdirSync(join(home, ".claude", "projects", "-repo"), { recursive: true });
      writeFileSync(join(home, ".claude", "projects", "-repo", "sess-7.jsonl"), "{}\n");
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
        state: "done", done_at: NOW, agents: [
          { address: "t1", agent: "claude", argv: ["claude"], at: 1, ended: NOW, session: "sess-7" },
          { address: "t2", agent: "claude", argv: ["claude"], at: 1, ended: NOW },
        ],
      })] });
      const { options } = pass(root, folder, {}, { home });
      expect(await lostLogsPass(options)).toEqual(["FOLD-1"]);
      const agents = listOf(root, folder).tasks[0].agents;
      expect([agents[0].log, agents[0].log_looked]).toEqual([join(home, ".claude", "projects", "-repo", "sess-7.jsonl"), NOW]);
      // The one with no session and no log to find is marked as looked for, and not looked for again.
      expect([agents[1].log, agents[1].log_looked]).toEqual([undefined, NOW]);
      expect(await lostLogsPass(options)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
  });

  test("a Done task is archived after its folder's days, and comes back when its agent works again", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#1`;
      const settings = { everywhere: { tasks: { archive_after: "7 days" } } };
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [
        task({ state: "done", done_at: NOW - 8 * 86_400_000 }),
        task({ id: 2, state: "done", done_at: NOW - 8 * 86_400_000, archived: NOW - 86_400_000 }),
      ] });
      const first = await archivePass(pass(root, folder, {}, { settings }).options);
      expect(first.archived).toEqual(["FOLD-1"]);
      expect(listOf(root, folder).tasks[0].archived).toBe(NOW);
      // Its agent works again: it comes back.
      const busy = { ...agent("t2", { status: { state: "working" } }), labels: { "herdr.task": `${slugOf(root, folder)}#2` } };
      const second = await archivePass(pass(root, folder, { t2: busy }, { settings }).options);
      expect(second.unarchived).toEqual(["FOLD-2"]);
      expect(listOf(root, folder).tasks[1].archived).toBeUndefined();
      // Off, or not a number of days: never.
      expect([archiveAfterMs(0), archiveAfterMs("off"), archiveAfterMs(null), archiveAfterMs("soon")]).toEqual([null, null, null, null]);
      expect(archiveAfterMs("7")).toBe(7 * 86_400_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the vendored scheduler is ended when an older install still runs one", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const live = pass(root, folder, { "herdr-automations": { address: "herdr-automations", state: "live" } });
      expect(await stopSchedulerPass(live.options)).toBe(true);
      expect(live.calls.some((call) => call.args[0] === "kill" && call.args[1] === "herdr-automations")).toBe(true);
      expect(live.calls.some((call) => call.args[0] === "rm" && call.args[1] === "herdr-automations")).toBe(true);
      // None running: nothing is asked of hc beyond the one read.
      const none = pass(root, folder, {});
      expect(await stopSchedulerPass(none.options)).toBe(false);
      expect(none.calls.some((call) => call.args[0] === "kill")).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a machine out of memory ends idle agents of Done tasks and tells the person once", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#1`;
      seedDone(root, folder);
      const terminal = { ...agent("t1"), labels: { "herdr.task": key } };
      // No scheduler runs any more: the alert goes on this machine's live Assistant.
      const assistant = { address: "t9", state: "live", labels: { "herdr.role": "assistant" } };
      const { calls, options } = pass(root, folder, { t1: terminal, t9: assistant }, {
        storeDir: root.dir,
        sample: () => ({ at: NOW, cores: 8, load: 1, cpu: 12, mem_total: 1, mem_used: 1, memory: 92, disk: 10, disks: [] }),
      });
      await memoryGuard(options);
      const label = calls.find((call) => call.args[0] === "label");
      expect(label?.args[1]).toBe("t9");
      expect(label?.args[2]).toContain("herdr.alert=");
      expect(label?.args[2]).toContain("Memory at 92%");
      expect(calls.some((call) => call.args[0] === "kill")).toBe(true);
      // Room again: the guard file goes, and nothing more is said.
      const calm = pass(root, folder, {}, {
        storeDir: root.dir,
        sample: () => ({ at: NOW, cores: 8, load: 1, cpu: 12, mem_total: 1, mem_used: 1, memory: 40, disk: 10, disks: [] }),
      });
      await memoryGuard(calm.options);
      expect(existsSync(join(root.dir, ".memory-guard.json"))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("an agent that comes back", () => {
  const machine = { entry: "collie", browserPath: null };

  test("the argv to start an agent again has no resume and no first message", () => {
    expect(baseArgv(["sh", "-lic", "claude", "--model", "sonnet", "--resume", "sess-1", "do the thing"]))
      .toEqual(["claude", ["claude", "--model", "sonnet"]]);
    expect(baseArgv(["codex", "--no-daemon", "resume", "sess-2", "carry on"]))
      .toEqual(["codex", ["codex", "--no-daemon"]]);
    expect(baseArgv(["omp", "--model=magpie/mify/x", "--resume=sess-omp", "carry on"]))
      .toEqual(["omp", ["omp", "--model=magpie/mify/x"]]);
    expect(baseArgv(["pi", "--model", "magpie/mify/x", "--session-id", "sess-pi", "carry on"]))
      .toEqual(["pi", ["pi", "--model", "magpie/mify/x"]]);
    expect(baseArgv(["bash", "-i"])).toEqual([null, null]);
    expect(resumeArgv("claude", ["claude", "--model", "sonnet"], "s1", "carry on"))
      .toEqual(["claude", "--model", "sonnet", "--resume", "s1", "carry on"]);
    expect(resumeArgv("codex", ["codex", "--no-daemon"], "s2")).toEqual(["codex", "resume", "--no-daemon", "s2"]);
    expect(resumeArgv("omp", ["omp", "--model=magpie/mify/x"], "s3", "carry on"))
      .toEqual(["omp", "--model=magpie/mify/x", "--resume=s3", "carry on"]);
    expect(resumeArgv("pi", ["pi", "--model", "magpie/mify/x"], "s4"))
      .toEqual(["pi", "--model", "magpie/mify/x", "--session-id", "s4"]);
  });

  test("the line typed into the recovered shell goes to its folder, without a parent Claude session", () => {
    const line = shellLine("/bin/zsh", "/repo/collie", { HERDR_BROWSER_TASK: "collie#1" }, ["claude", "--resume", "s1"]);
    // A value a shell would read as a comment is quoted, as the vendored command quotes it.
    expect(line).toContain("cd /repo/collie && HERDR_BROWSER_TASK='collie#1' claude --resume s1");
    expect(line.startsWith("for v in $(env")).toBe(true);
    // Started without the person's shell: their aliases stay out.
    expect(shellLine("/bin/zsh", null, {}, ["claude"], true)).toContain("command claude");
    // fish takes the line without the for-in-do.
    expect(shellLine("/usr/bin/fish", "/repo", {}, ["claude"]).startsWith("cd /repo && claude")).toBe(true);
    // A shell that is not one of these gets the agent alone.
    expect(shellLine("/usr/bin/nu", "/repo", {}, ["claude"])).toBe("claude");
  });

  test("a new agent hears its session is gone, and what task it is on", () => {
    const message = lostMessage("FOLD-1", "---\nname: worker\n---\nBe careful.");
    expect(message).toContain("Your earlier session is gone");
    expect(message).toContain("You work on task FOLD-1");
    expect(message).toContain("Be careful.");
    expect(taskRef({ name: "driver-fold-1", labels: { "herdr.task": "x#1" } })).toBe("FOLD-1");
    expect(taskRef({ name: "worker", labels: {} })).toBeNull();
  });

  test("a running agent's record is kept, and a shell the core left gets its agent typed back", async () => {
    const { root, folder, dir } = sandbox();
    const home = mkdtempSync(join(tmpdir(), "collie-revive-"));
    try {
      mkdirSync(join(home, ".claude", "sessions"), { recursive: true });
      writeFileSync(join(home, ".claude", "sessions", "4242.json"), JSON.stringify({ sessionId: "sess-1" }));
      const key = `${slugOf(root, folder)}#1`;
      // Its log is on disk, so a resume can find the session again.
      const log = join(home, ".claude", "projects", "-repo", "sess-1.jsonl");
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, "{}\n");
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
        state: "running", started_at: 1, agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1, session: "sess-1", log }],
      })] });
      const runningAgent = {
        address: "t1", state: "live", pid: 100, argv: ["claude"], cwd: folder,
        foreground: { name: "claude", pid: 4242, cwd: folder }, status: { state: "working" },
        labels: { "herdr.task": key, "herdr.role": "worker" },
      };
      const calls: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: [runningAgent] });
        if (args[0] === "get") return JSON.stringify(runningAgent);
        return "{}";
      };
      const report = await revivePass({ root, now: Date.now(), run, home, machine });
      // Its record says how to start it again on its own session.
      const label = calls.find((call) => call[0] === "label")!;
      expect(label[2]).toContain("herdr.resume=");
      expect(JSON.parse(label[2].slice("herdr.resume=".length)).session).toBe("sess-1");
      expect(report.revived ?? []).toEqual([]);

      // The core gave it a plain shell: the agent is typed back into it, resuming that session.
      // The record the first pass wrote is on the terminal, as herdr keeps a label.
      const record = label[2];
      const shell = {
        ...runningAgent, pid: 200, argv: ["/bin/zsh"], foreground: { name: "zsh", pid: 999 }, status: { state: "idle" },
        labels: { ...runningAgent.labels, "herdr.resume": record.slice("herdr.resume=".length) },
      };
      const second: string[][] = [];
      const run2: RuntimeRunner = async (_file, args) => {
        second.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: [shell] });
        if (args[0] === "get") return JSON.stringify(shell);
        return "{}";
      };
      const revived = await revivePass({ root, now: Date.now(), run: run2, home, machine });
      const sent = second.find((call) => call[0] === "send")!;
      expect(sent[2]).toContain("--resume sess-1");
      expect(revived.revived).toEqual([{ terminal: "t1", how: "resume", session: "sess-1" }]);
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
  });

  test("a revived omp task agent gets its allow overlay and resume flag", async () => {
    const { root, folder, dir } = sandbox();
    const home = mkdtempSync(join(tmpdir(), "collie-revive-omp-"));
    const app = mkdtempSync(join(tmpdir(), "collie-revive-app-"));
    try {
      const key = `${slugOf(root, folder)}#1`;
      const log = join(home, ".omp", "agent", "sessions", "-repo", "2026-12-01_0199_sess-omp.jsonl");
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, `${JSON.stringify({ type: "session", cwd: folder })}\n`);
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({
        state: "running", started_at: 1, agents: [{ address: "t1", agent: "omp", argv: ["omp", "--model=x"], at: 1, session: "sess-omp", log }],
      })] });
      const record = JSON.stringify({ kind: "omp", session: "sess-omp", log, argv: ["omp", "--model=x"], cwd: folder, shell: true });
      const shell = {
        address: "t1", state: "live", pid: 200, argv: ["/bin/zsh"], cwd: folder,
        foreground: { name: "zsh", pid: 999 }, status: { state: "idle" },
        labels: { "herdr.task": key, "herdr.role": "worker", "herdr.resume": record },
      };
      const calls: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: [shell] });
        if (args[0] === "get") return JSON.stringify(shell);
        return "{}";
      };
      const ompConfig = join(app, "data", "omp-allow.yml");
      const report = await revivePass({ root, now: Date.now(), run, home, machine: { ...machine, ompConfig } });
      const sent = calls.find((call) => call[0] === "send")!;
      expect(sent[2]).toContain(`--config=${ompConfig}`);
      expect(sent[2]).toContain("--resume=sess-omp");
      expect(readFileSync(ompConfig, "utf8")).toContain('"collie task status *"');
      expect(report.revived).toEqual([{ terminal: "t1", how: "resume", session: "sess-omp" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
      rmSync(app, { recursive: true, force: true });
    }
  });
});

describe("ported list", () => {
  const list = (root: StoreRoot, folder: string, over: Json = {}) =>
    listTasks({ root, folder, now: 1_700_000_000_000, run: hc(), ...over });

  test("list --slim answers the ref, status and needs a reader asks for", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task()] });
      const result = await list(root, folder, { slim: true });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const first = result.groups[0].tasks[0];
      expect([first.ref, first.status, first.needs]).toEqual(["FOLD-1", "todo", null]);
      expect(first.folder).toBeUndefined();
      expect(first.status_text).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a running task is projected over its live agents, and its helpers are listed", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task({ state: "running", started_at: 1 })] });
      const key = `${slugOf(root, folder)}#1`;
      const terminals = [
        { address: "t1", state: "live", status: { state: "working" }, foreground: { name: "claude" }, labels: { "herdr.task": key, "herdr.role": "driver" } },
        { address: "t2", state: "live", parent: "t1", status: { state: "working" }, foreground: { name: "claude" }, labels: { "herdr.task": key, "herdr.role": "reviewer", "herdr.tab": "tab2" } },
      ];
      const result = await listTasks({ root, folder, now: 1_700_000_000_000, run: hc(terminals) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const first = result.groups[0].tasks[0];
      expect([first.status, first.needs]).toEqual(["working", null]);
      expect(first.live.map((agent: Json) => agent.address)).toEqual(["t1"]);
      expect(first.subagents.map((agent: Json) => [agent.address, agent.role])).toEqual([["t2", "reviewer"]]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("archived tasks are counted and hidden; --archived lists them and drops the count", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks: [task(), task({ id: 2, archived: 1_700_000_000_000 })] });
      const live = await list(root, folder);
      expect(live.ok && live.groups[0].tasks.map((item: Json) => item.id)).toEqual([1]);
      expect(live.ok && live.groups[0].archived).toBe(1);
      const archived = await list(root, folder, { archived: true });
      expect(archived.ok && archived.groups[0].tasks.map((item: Json) => item.id)).toEqual([2]);
      expect(archived.ok && "archived" in archived.groups[0]).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--all answers every list in the root, and a list with no file yet is empty", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2, tasks: [task()] });
      mkdirSync(join(dir, "second"), { recursive: true });
      const second = realpathSync(join(dir, "second"));
      // A list whose own file does not exist yet: the vendored command answers it as an empty group.
      seedList(root, second, { folder: second, prefix: "SEC", next: 1, tasks: [] });
      const result = await list(root, folder, { all: true });
      expect(result.ok && result.groups.map((group: Json) => group.folder)).toEqual([folder, second]);
      expect(result.ok && result.groups[1].tasks).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a queued todo reuses the running task's live projection instead of asking herdr again", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, {
        version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3,
        tasks: [
          task({ id: 1, state: "running", started_at: 1_600_000_000_000 }),
          task({ id: 2, queued_at: 1_700_000_000_000 }),
        ],
      });
      const key = `${slugOf(root, folder)}#1`;
      const terminals = [{ address: "t1", state: "live", status: { state: "working" }, foreground: { name: "claude" }, labels: { "herdr.task": key } }];
      const calls: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        return args[0] === "ls" ? JSON.stringify({ terminals }) : "{}";
      };
      const result = await listTasks({ root, folder, now: 1_700_000_000_000, run });
      expect(result.ok).toBe(true);
      // One read for the running task's agents and one for its helpers; the queued todo's wait
      // reason reads that same projection instead of asking herdr once per running task.
      expect(calls.filter((args) => args[0] === "ls").length).toBe(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a queued todo says why it waits, and the lists this port cannot project are declined", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const base = { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2 };
      // A queued todo is answered now: nothing in its list holds it, so the machine's hold (none
      // here) is what it says.
      seed(root, folder, { ...base, tasks: [task({ queued_at: 1_700_000_000_000 })] });
      const queued = await list(root, folder);
      expect(queued.ok).toBe(true);
      if (queued.ok) expect(queued.groups[0].tasks[0].reason).toBe(null);
      seed(root, folder, { ...base, prefix: undefined, tasks: [task()] });
      const fresh = await list(root, folder);
      expect(fresh.ok).toBe(true);
      expect(listOf(root, folder).prefix).toBe("FOLD");
      // A blocked agent with nothing in its log or held for it waits with a question for the person.
      seed(root, folder, { ...base, tasks: [task({ state: "running", started_at: 1 })] });
      const blocked = [{ address: "t1", state: "live", status: { state: "blocked" }, foreground: { name: "claude" }, labels: { "herdr.task": `${slugOf(root, folder)}#1` } }];
      const answered = await listTasks({ root, folder, now: 1_700_000_000_000, run: hc(blocked) });
      expect(answered.ok).toBe(true);
      if (answered.ok) expect(answered.groups[0].tasks[0]).toMatchObject({ status: "needs", needs: "asks", why: "Question for you" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
