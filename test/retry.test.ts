import { describe, expect, test } from "bun:test";
import { readPassState, writePassState } from "../plugins/state/pass-state.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locate, openStore, readList, slugOf, storePath, storeRoot, type Json } from "../plugins/task/store.ts";
import { scratchRoot, seedList } from "./support/store.ts";
import { cantGoOn, handover, head, retryOne, retryPass, takesOver } from "../service/flows/task-retry.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

const NOW = new Date(2026, 11, 5, 10, 0, 0, 0).getTime();
const machine = { entry: "collie", browserPath: null, shell: "/bin/sh", platform: "darwin", lowPriority: false, scope: null, memoryCap: null };

/** A log that ends on a provider cut, after `tries` cuts and a nudge in between. */
const cutLog = (tries: number, error: Json = { text: "API error 529", code: "server_overloaded", status: 529 }, at = NOW): string => {
  const lines: Json[] = [{ type: "user", message: { content: "do the thing" } }];
  for (let n = 0; n < tries; n++) {
    lines.push({
      type: "assistant", isApiErrorMessage: true, uuid: `u${n}`, timestamp: new Date(at).toISOString(),
      message: { content: [{ text: error.text }] }, error: error.code, apiErrorStatus: error.status,
    });
    if (n < tries - 1) lines.push({ type: "user", message: { content: "Your last turn was cut off by the model's provider (x). Carry on" } });
  }
  return lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
};

const sandbox = (): { root: ReturnType<typeof storeRoot>; folder: string; dir: string; home: string } => {
  const dir = mkdtempSync(join(tmpdir(), "collie-retry-"));
  mkdirSync(join(dir, "folder"), { recursive: true });
  mkdirSync(join(dir, "tasks"), { recursive: true });
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  return { root: scratchRoot(dir), folder: realpathSync(join(dir, "folder")), dir, home };
};

const terminal = (address: string, over: Json = {}): Json => ({
  address, state: "live", foreground: { name: "claude", pid: 4242 }, status: { state: "idle" },
  labels: { "herdr.task": "{{key}}", "herdr.role": "worker" }, ...over,
});

describe("a turn the provider cut off", () => {
  test("the first cut waits a minute, and a nudge goes out when it is due", async () => {
    const { dir, home } = sandbox();
    try {
      const log = join(dir, "log.jsonl");
      writeFileSync(log, cutLog(1));
      const calls: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "get") return JSON.stringify({ address: "t1", state: "live", labels: {} });
        return "{}";
      };
      const report: Json = {};
      const screen = async () => "";
      const row = await retryOne({ row: null, terminal: terminal("t1"), log, report, now: NOW, run, home, screen });
      expect(row).toMatchObject({ address: "t1", tries: 1, reason: "Provider overloaded", due: NOW + 60_000 });
      expect(report.retries).toEqual([{ address: "t1", reason: "Provider overloaded", tries: 1, over: false }]);
      // Not due yet: nothing is sent.
      expect(await retryOne({ row, terminal: terminal("t1"), log, report, now: NOW + 30_000, run, home, screen })).toEqual(row);
      expect(calls.some((call) => call[0] === "send")).toBe(false);
      // Due, idle, and nobody typing: "carry on" goes in, and the row says it was nudged.
      const nudged = await retryOne({ row, terminal: terminal("t1"), log, report, now: NOW + 61_000, run, home, screen });
      expect(nudged).toMatchObject({ nudged: NOW + 61_000 });
      expect(nudged?.due).toBeUndefined();
      const sent = calls.find((call) => call[0] === "send")!;
      expect(sent[2]).toContain("cut off by the model's provider");
      // Someone is typing into it: nothing is sent, and the next round tries again.
      const typingRun: RuntimeRunner = async (_file, args) => {
        if (args[0] === "get") return JSON.stringify({ address: "t1", state: "live", labels: { "herdr.typing": String(NOW + 61_000) } });
        return "{}";
      };
      // The terminal's own label says its chat box holds unsent words (as the pass's detail has).
      const again = await retryOne({
        row, terminal: terminal("t1", { labels: { "herdr.typing": String(NOW + 61_000) } }),
        log, report, now: NOW + 61_000, run: typingRun, home, screen,
      });
      expect(again?.nudged).toBeUndefined();
      expect(again?.due).toBe(NOW + 60_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the fifth cut is over, and an error waiting can't fix is over at once", async () => {
    const { dir, home } = sandbox();
    try {
      const run: RuntimeRunner = async () => "{}";
      const screen = async () => "";
      const five = join(dir, "five.jsonl");
      writeFileSync(five, cutLog(5));
      expect(await retryOne({ row: null, terminal: terminal("t1"), log: five, report: {}, now: NOW, run, home, screen }))
        .toMatchObject({ over: true, tries: 5, reason: "Provider overloaded, still after 5 tries" });
      const signedOut = join(dir, "out.jsonl");
      writeFileSync(signedOut, cutLog(1, { text: "please run /login", code: "", status: 0 }));
      expect(await retryOne({ row: null, terminal: terminal("t1"), log: signedOut, report: {}, now: NOW, run, home, screen }))
        .toMatchObject({ over: true, reason: "Signed out" });
      // No cut at all: nothing to retry.
      const clean = join(dir, "clean.jsonl");
      writeFileSync(clean, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } }) + "\n");
      expect(await retryOne({ row: null, terminal: terminal("t1"), log: clean, report: {}, now: NOW, run, home, screen })).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a cut that ended long before Herdr saw it is left to the person", async () => {
    const { dir, home } = sandbox();
    try {
      const log = join(dir, "old.jsonl");
      // The cut's own timestamp is an hour old.
      writeFileSync(log, cutLog(1, undefined, NOW - 3_600_000));
      const row = await retryOne({ row: null, terminal: terminal("t1"), log, report: {}, now: NOW, run: async () => "{}", home, screen: async () => "" });
      expect(row).toMatchObject({ stale: true, address: "t1" });
      expect(row?.due).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("which reasons a backup is for, and what a handover says", () => {
    expect([takesOver("Out of allowance until 5pm"), takesOver("Signed out"), takesOver("Provider overloaded, still after 5 tries"), takesOver("Provider overloaded")])
      .toEqual([true, true, true, false]);
    expect([head("Out of allowance until 5pm"), head("Provider overloaded, still after 5 tries"), head(null)])
      .toEqual(["Out of allowance", "Provider overloaded", "Provider error"]);
    const { dir } = sandbox();
    try {
      const root = scratchRoot(dir);
      const store = openStore(root, locate(root, join(dir, "folder")), false);
      const task = { id: 1, title: "T", agents: [] } as Json;
      const text = handover({ store, task, running: "claude", kind: "codex", reason: "Out of allowance", log: null, now: NOW });
      expect(text.startsWith('<herdr-backup from="claude" to="codex" why="Out of allowance">')).toBe(true);
      expect(text).toContain("you take over from Claude Code");
      expect(text).toContain("not a git folder");
      store.close(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task's row is kept on the task, and reviewers and asks are left alone", async () => {
    const { root, folder, dir, home } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#1`;
      const log = join(dir, "log.jsonl");
      writeFileSync(log, cutLog(1));
      mkdirSync(join(root.dir), { recursive: true });
      seedList(root, folder, {
        version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3,
        tasks: [
          { id: 1, title: "Worker", prompt: "", mode: "here", state: "running", created_at: 1, started_at: 1, agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1, log }], depends_on: [] },
          { id: 2, title: "Reviewer", prompt: "", mode: "here", state: "running", created_at: 1, started_at: 1, agents: [{ address: "t2", agent: "claude", argv: ["claude"], at: 1, log }], depends_on: [] },
        ],
      })
      const worker = terminal("t1", { labels: { "herdr.task": key, "herdr.role": "worker" } });
      const reviewer = terminal("t2", { labels: { "herdr.task": `${slugOf(root, folder)}#2`, "herdr.role": "reviewer" } });
      const run: RuntimeRunner = async (_file, args) => {
        if (args[0] === "ls") return JSON.stringify({ terminals: [worker, reviewer] });
        if (args[0] === "get") return JSON.stringify(args[1] === "t1" ? worker : reviewer);
        return "{}";
      };
      const report = await retryPass({
        root, settings: {}, now: NOW, run, home, machine, templates: join(dir, "templates"), worktreesRoot: join(dir, "worktrees"),
        screen: async () => "",
      });
      expect(report.retries).toHaveLength(1);
      const stored = readList(root, storePath(root, folder).slug);
      expect(stored.tasks[0].retry).toMatchObject({ address: "t1", reason: "Provider overloaded", tries: 1 });
      // A reviewer is left alone; nothing is written for it.
      expect(stored.tasks[1].retry).toBeUndefined();
      const rows = readPassState(root.db, "retries");
      expect(Object.keys(rows)).toEqual(["t1"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the fifth cut starts the other CLI, and ends the one that can't go on", async () => {
    const { root, folder, dir, home } = sandbox();
    try {
      const key = `${slugOf(root, folder)}#1`;
      const log = join(dir, "log.jsonl");
      writeFileSync(log, cutLog(5));
      seedList(root, folder, {
        version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2,
        tasks: [{ id: 1, title: "Worker", prompt: "ship it", mode: "here", space: "main", state: "running", created_at: 1, started_at: 1,
          agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1, log }], depends_on: [] }],
      })
      const worker = terminal("t1", { labels: { "herdr.task": key, "herdr.role": "worker", "herdr.agent": "claude", "herdr.space": "main" } });
      const calls: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.task=" + key) ? [worker] : [] });
        if (args[0] === "get") return JSON.stringify(args[1] === "t1" ? worker : { state: "dead" });
        if (args[0] === "exec") return 'claude="loggedIn": true\ncodex=logged in\n';
        if (args[0] === "run") return JSON.stringify({ address: "t9" });
        return "{}";
      };
      const report = await retryPass({
        root, settings: {}, now: NOW, run, home, machine, templates: join(dir, "templates"), worktreesRoot: join(dir, "worktrees"),
        screen: async () => "",
      });
      expect(report.retries).toEqual([{ address: "t1", reason: "Provider overloaded, still after 5 tries", tries: 5, over: true }]);
      expect(report.backups_started).toEqual([{ task: `${folder}#1`, from: "claude", to: "codex", why: "Provider overloaded, still after 5 tries", terminal: "t9" }]);
      const stored = readList(root, storePath(root, folder).slug);
      expect(stored.tasks[0].backup).toMatchObject({ from: "claude", to: "codex", state: "started", address: "t9", from_address: "t1" });
      expect(stored.tasks[0].agents.at(-1)).toMatchObject({ address: "t9", agent: "codex" });
      expect(stored.tasks[0].retry).toBeUndefined();
      // The stuck agent is ended, and the backup starts on the same worktree-free folder.
      expect(calls.some((call) => call[0] === "kill" && call[1] === "t1")).toBe(true);
      const launched = calls.find((call) => call[0] === "run")!;
      expect(launched.join(" ")).toContain("--cwd " + folder);
      expect(launched.join(" ")).toContain("<herdr-backup");
      expect(launched.join(" ")).toContain("Your task, FOLD-1:");
      // Nothing is left to retry for it (an all-empty table is not written at all).
      const rows = readPassState(root.db, "retries");
      expect(rows).toEqual({});
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an explicit omp or pi backup is refused when not installed, and accepted when installed", async () => {
    const setup = (execOut) => {
      const { root, folder, dir, home } = sandbox();
      const key = `${slugOf(root, locate(root, folder).folder)}#1`;
      const log = join(dir, "log.jsonl");
      writeFileSync(log, cutLog(5));
      seedList(root, folder, {
        version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2,
        tasks: [{ id: 1, title: "Worker", prompt: "ship it", mode: "here", space: "main", state: "running", created_at: 1, started_at: 1,
          agents: [{ address: "t1", agent: "claude", argv: ["claude"], at: 1, log }], depends_on: [] }],
      });
      const worker = terminal("t1", { labels: { "herdr.task": key, "herdr.role": "worker", "herdr.agent": "claude", "herdr.space": "main" } });
      const calls: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.task=" + key) ? [worker] : [] });
        if (args[0] === "get") return JSON.stringify(args[1] === "t1" ? worker : { state: "dead" });
        if (args[0] === "exec") return execOut;
        if (args[0] === "run") return JSON.stringify({ address: "t9" });
        return "{}";
      };
      return { root, folder, dir, home, run, calls };
    };
    const runPass = async (execOut, agent) => {
      const s = setup(execOut);
      try {
        const report = await retryPass({
          root: s.root, settings: { everywhere: { backup: { agent } } }, now: NOW, run: s.run, home: s.home, machine,
          templates: join(s.dir, "templates"), worktreesRoot: join(s.dir, "worktrees"), screen: async () => "",
        });
        const store = openStore(s.root, locate(s.root, s.folder));
        const stored = store.data;
        store.close(false);
        return { report, stored, calls: s.calls };
      } finally { rmSync(s.dir, { recursive: true, force: true }); }
    };
    // Installed: the backup takes over as omp.
    const installed = await runPass('claude="loggedIn": true\ncodex=logged in\nomp=installed\npi=missing\n', "omp");
    expect(installed.report.backups_started).toEqual([{ task: `${installed.stored.folder}#1`, from: "claude", to: "omp", why: "Provider overloaded, still after 5 tries", terminal: "t9" }]);
    expect(installed.stored.tasks[0].backup).toMatchObject({ from: "claude", to: "omp", state: "started", address: "t9" });
    expect(installed.stored.tasks[0].agents.at(-1)).toMatchObject({ address: "t9", agent: "omp" });
    // Missing: refused, with the reason on the row.
    const missing = await runPass('claude="loggedIn": true\ncodex=logged in\nomp=missing\npi=missing\n', "omp");
    expect(missing.report.backups_started).toBeUndefined();
    expect(missing.stored.tasks[0].backup).toBeUndefined();
    expect(missing.stored.tasks[0].retry.reason).toContain("backup not");
    // Unknown state (no line for it): refused rather than taken on faith.
    const unknown = await runPass('claude="loggedIn": true\ncodex=logged in\n', "pi");
    expect(unknown.report.backups_started).toBeUndefined();
    expect(unknown.stored.tasks[0].backup).toBeUndefined();
    expect(unknown.stored.tasks[0].retry.reason).toBe("Provider overloaded, backup unknown");
  });
});
