import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoLine, autoRef, autoView, diffEvents, eventBrief, findAuto, matches, nextRun, parseOn } from "../kernel/automations.ts";
import { parseEvery } from "../kernel/schedule.ts";
import { automationsPass, statusOf } from "../service/flows/automations.ts";
import { locate, openStore, storePath, storeRoot, type Json } from "../plugins/task/store.ts";
import { scratchRoot, seedList } from "./support/store.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

// Automations: the words, lookups, events and next times are compared with the answers recorded for fixed records (test/goldens/auto.json, captured once), then fired.
// The answers for these fixed inputs, captured once in test/goldens/.
const recorded = JSON.parse(readFileSync(new URL("./goldens/auto.json", import.meta.url), "utf8"));
const NOW = recorded.now as number;

const AUTO: Json = {
  id: 1, title: "Nightly  build ", prompt: "do it", mode: "here", agent: "codex", on: ["ready", "failed"],
  match: "nightly build", space: "alpha", paused: false, next_run: NOW + 3_600_000, last_run: null,
  last_task: null, last_error: null, runs: [], created: NOW - 86_400_000, every: parseEvery("weekdays 9:00", NOW),
};
const EVENT_AUTO: Json = { id: 2, title: "On ready", prompt: "", mode: "here", on: ["ready"], paused: false, runs: [], space: null };
const view = (automation: Json, enabled = true) => autoView({ prefix: "FOLD", folder: "/repo/collie", automation, enabled });

describe("an automation", () => {
  test("its words, its id, its view and its line are the recorded ones", () => {
    expect({
      ready: parseOn("ready"), "ready,failed": parseOn("ready,failed"), "ready failed": parseOn("ready failed"), " READY , failed ": parseOn(" READY , failed "),
    }).toEqual(recorded.parse_on);
    for (const [text, expected] of Object.entries(recorded.parse_on_bad)) {
      if (typeof expected === "string") expect(() => parseOn(text)).toThrow(expected);
    }
    const found = (ref: string) => {
      try {
        return findAuto({ prefix: "FOLD", folder: "/repo/collie", automations: [AUTO, EVENT_AUTO] }, ref).id;
      } catch (error) {
        return String(error instanceof Error ? error.message : error);
      }
    };
    expect(Object.fromEntries(["A1", "1", "FOLD-A1", "fold-a1", "OTHER-A1", "x", "A9"].map((ref) => [ref, found(ref)]))).toEqual(recorded.find_auto);
    expect({ time: view(AUTO), event: view(EVENT_AUTO) }).toEqual(recorded.auto_view);
    expect({
      time: autoLine(view(AUTO)), event: autoLine(view(EVENT_AUTO)),
      paused: autoLine({ ...view(AUTO), paused: true }), off: autoLine({ ...view(AUTO), enabled: false }),
      error: autoLine({ ...view(AUTO), last_error: { message: "It has no space to start in." } }),
    }).toEqual(recorded.auto_line);
  });

  test("what it matches, what set it off, its next time and how a task is are the recorded ones", () => {
    expect({
      words: matches(AUTO, { title: "The nightly build again", branch: null }),
      words_missing: matches(AUTO, { title: "Something else", branch: null }),
      none: matches(EVENT_AUTO, { title: "Anything", branch: null }),
      branch: matches({ match: "branch:task/*" }, { title: "x", branch: "task/1-x" }),
      branch_no: matches({ match: "branch:task/*" }, { title: "x", branch: "main" }),
    }).toEqual(recorded.matches);
    expect({
      own: eventBrief("ready", { ref: "FOLD-1", title: "Ship   it " }),
      here: eventBrief("failed", { ref: "FOLD-2", title: "Other" }, { machine: null, folder: "/repo/other" }),
      machine: eventBrief("stalled", { ref: "FOLD-3", title: "Third" }, { machine: "vm-b", folder: "/srv/app" }),
    }).toEqual(recorded.event_brief);
    expect({
      weekdays: nextRun(parseEvery("weekdays 9:00", NOW), NOW),
      daily: nextRun(parseEvery("daily 9:00,17:30", NOW), NOW),
      interval: nextRun(parseEvery("every 30 minutes", NOW), NOW),
      once_past: nextRun(parseEvery("once 2023-11-01 9:00", NOW), NOW),
      none: nextRun(null, NOW),
    }).toEqual(recorded.next_run);
    expect({
      todo: statusOf({ state: "todo" }, []),
      ready: statusOf({ state: "ready" }, [{ status: { state: "working" } }]),
      working: statusOf({ state: "running" }, [{ status: { state: "idle" } }, { status: "blocked" }]),
      done: statusOf({ state: "running" }, [{ status: "done" }, { status: "working" }]),
      stopped: statusOf({ state: "running" }, []),
      odd: statusOf({ state: "running" }, [{ status: "weird" }]),
    }).toEqual(recorded.status_of);
  });

  test("what happened to tasks since the last look is the recorded answer", () => {
    const facts = (over: Json = {}): Json => ({
      id: 1, ref: "FOLD-1", title: "Ship it", branch: null, state: "running", status: "working",
      needs: null, attention: null, automation: null, starting: false, ...over,
    });
    const seen: Json = {};
    const first = diffEvents([facts()], seen, NOW);
    const seen2: Json = {};
    diffEvents([facts()], seen2, NOW);
    const second = diffEvents([facts({ status: "done", needs: "asks" }), facts({ id: 2, state: "ready" }), facts({ id: 3, state: "todo" })], seen2, NOW);
    const third = diffEvents([facts({ status: "stopped" }), facts({ id: 2, state: "ready" }), facts({ id: 3, state: "todo", attention: "Couldn't start: x" })], seen2, NOW);
    expect({
      first: first.map(([event, f]) => [event, f.id]),
      second: second.map(([event, f]) => [event, f.id]),
      third: third.map(([event, f]) => [event, f.id]),
      seen: seen2,
    }).toEqual(recorded.diff_events);
  });
});

describe("the automations pass", () => {
  const sandbox = () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-auto-"));
    mkdirSync(join(dir, "folder"), { recursive: true });
    mkdirSync(join(dir, "tasks"), { recursive: true });
    return { root: scratchRoot(dir), folder: join(dir, "folder"), dir };
  };
  const machine = { entry: "collie", browserPath: null, shell: "/bin/sh", platform: "darwin", lowPriority: false, scope: null, memoryCap: null };
  const run: RuntimeRunner = async (_file, args) => {
    if (args[0] === "ls") return JSON.stringify({ terminals: [] });
    if (args[0] === "get") return JSON.stringify({ state: "dead" });
    if (args[0] === "run") return JSON.stringify({ address: "t9" });
    return "{}";
  };
  const seed = (root: Json, folder: string, data: Json): void => {
    seedList(root, folder, { version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 1, ...data })
  };

  test("a time that came fires it once, with a fresh agent; its own tasks never set it off again", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { tasks: [], automations: [{ ...AUTO, space: "alpha", next_run: NOW - 1000, on: null, match: null, every: parseEvery("every 30 minutes", NOW) }], auto_next: 2 });
      const store = openStore(root, locate(root, folder));
      const report: Json = { fired: [] };
      const seen: Json = {};
      const options = { root, settings: {}, now: NOW, run, home: dir, machine, templates: join(dir, "templates"), worktreesRoot: join(dir, "worktrees") };
      await automationsPass({ ...options, store, seen, report });
      expect(report.fired).toEqual([{ folder, automation: "FOLD-A1", task: "FOLD-1", why: "time" }]);
      const task = store.data.tasks[0];
      expect(task).toMatchObject({ id: 1, title: "Nightly  build ", prompt: "do it", automation: 1, state: "running", agents: [{ address: "t9" }] });
      const automation = store.data.automations[0];
      expect(automation.next_run).toBeGreaterThan(NOW);
      expect(automation.runs).toEqual([{ at: NOW, why: "time", task: "FOLD-1" }]);
      expect(automation.last_task).toBe("FOLD-1");
      // Its time moved on: nothing fires again, and its own task doesn't set it off either.
      const again: Json = { fired: [] };
      await automationsPass({ ...options, store, seen, report: again });
      expect(again.fired).toEqual([]);
      expect(store.data.tasks).toHaveLength(1);
      store.close(true);

      // An event it hears: a task that became ready since the last look fires it once.
      seed(root, folder, {
        next: 2,
        tasks: [{ id: 1, title: "Ship it", prompt: "", mode: "here", state: "todo", created_at: 1, agents: [], depends_on: [] }],
        automations: [{ ...EVENT_AUTO, space: "alpha" }], auto_next: 3,
      });
      const second = openStore(root, locate(root, folder));
      const seen2: Json = { _init: true, "1": { state: "todo", status: "todo", needs: null, attention: null, quiet: null, stalled: false } };
      second.data.tasks[0].state = "ready";
      const fired: Json = { fired: [] };
      await automationsPass({ ...options, store: second, seen: seen2, report: fired });
      expect(fired.fired).toEqual([{ folder, automation: "FOLD-A2", task: "FOLD-2", why: "ready: FOLD-1" }]);
      expect(second.data.tasks[1].prompt).toContain("Set off by: task FOLD-1 (Ship it) is ready, in this folder.");
      // The task it added is its own: it never sets it off again.
      const third: Json = { fired: [] };
      second.data.tasks[1].state = "ready";
      await automationsPass({ ...options, store: second, seen: { _init: true, "1": { state: "ready", status: "ready", needs: null, attention: null, quiet: null, stalled: false }, "2": { state: "running", status: "working", needs: null, attention: null, quiet: null, stalled: false } }, report: third });
      expect(third.fired).toEqual([]);
      second.close(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a paused automation, and one turned off in Settings, fire nothing", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { tasks: [], automations: [{ ...AUTO, space: "alpha", next_run: NOW - 1000, paused: true }], auto_next: 2 });
      const store = openStore(root, locate(root, folder));
      const report: Json = { fired: [] };
      await automationsPass({
        root, settings: {}, now: NOW, run, home: dir, machine, templates: join(dir, "templates"), worktreesRoot: join(dir, "worktrees"),
        store, seen: {}, report,
      });
      expect(report.fired).toEqual([]);
      store.close(false);

      seed(root, folder, { tasks: [], automations: [{ ...AUTO, space: "alpha", next_run: NOW - 1000 }], auto_next: 2 });
      const off = openStore(root, locate(root, folder));
      const quiet: Json = { fired: [] };
      await automationsPass({
        root, settings: { everywhere: { automations: { enabled: false } } }, now: NOW, run, home: dir, machine,
        templates: join(dir, "templates"), worktreesRoot: join(dir, "worktrees"), store: off, seen: {}, report: quiet,
      });
      expect(quiet.fired).toEqual([]);
      // Its time still moved on while it was off, so it doesn't fire a burst when turned back on.
      expect(off.data.automations[0].next_run).toBeGreaterThan(NOW);
      off.close(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
