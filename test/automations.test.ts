import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoLine, autoRef, autoView, diffEvents, eventBrief, findAuto, fromText, matches, nextRun, parseOn } from "../kernel/automations.ts";
import { parseEvery } from "../kernel/schedule.ts";
import { automationsPass, feed, fromEvents, statusOf, watchFrom } from "../service/flows/automations.ts";
import { CollieService } from "../service/main.ts";
import { locate, openStore, storePath, storeRoot, type Json } from "../plugins/task/store.ts";
import { judge } from "./support/judge.ts";
import { scratchRoot, seedList } from "./support/store.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

// Automations: the words, lookups, events and next times are compared with the answers recorded for fixed records (test/goldens/auto.json, captured once), then fired.
// The answers for these fixed inputs, captured once in test/goldens/.
const recorded = JSON.parse(readFileSync(new URL("./goldens/auto.json", import.meta.url), "utf8"));
const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const NOW = recorded.now as number;

const AUTO: Json = {
  id: 1, title: "Nightly  build ", prompt: "do it", mode: "here", agent: "codex", on: ["ready", "failed"],
  match: "nightly build", space: "alpha", paused: false, next_run: NOW + 3_600_000, last_run: null,
  last_task: null, last_error: null, created: NOW - 86_400_000, every: parseEvery("weekdays 9:00", NOW),
};
const EVENT_AUTO: Json = { id: 2, title: "On ready", prompt: "", mode: "here", on: ["ready"], paused: false, space: null };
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

  test("a --from automation keeps its last look in a memo, never on the entity", async () => {
    const { root, folder, dir } = sandbox();
    const other = join(dir, "other");
    mkdirSync(other, { recursive: true });
    try {
      const task = { id: 1, title: "Ship it", state: "todo", created_at: NOW - 1000, agents: [] };
      seed(root, other, { tasks: [task], automations: [], auto_next: 1 });
      seed(root, folder, { tasks: [], automations: [{ ...EVENT_AUTO, from: { machine: null, folder: other } }], auto_next: 3 });
      const store = openStore(root, locate(root, folder));
      const automation = store.data.automations[0];
      const options = { root, run, home: dir, now: NOW };
      const look = async () => ({ [fromText(automation.from)]: await feed({ ...options, folder: other }) });
      expect(await watchFrom({ ...options, store, automation })).toBeNull();
      expect(automation.from_seen).toBeUndefined();
      // The first look is the baseline: nothing is news yet.
      expect(fromEvents({ ...options, store, automation, feeds: await look() })).toEqual([]);
      // The source's task becomes ready: that is news, and the entity still holds no copy.
      seed(root, other, { tasks: [{ ...task, state: "ready" }], automations: [], auto_next: 1 });
      expect(fromEvents({ ...options, store, automation, feeds: await look() }).map(([event]) => event)).toContain("ready");
      expect(automation.from_seen).toBeUndefined();
      store.close(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a time that came fires it once and asks the judge; it writes no Task of its own", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { tasks: [], automations: [{ ...AUTO, space: "alpha", next_run: NOW - 1000, on: null, match: null, every: parseEvery("every 30 minutes", NOW) }], auto_next: 2 });
      const report: Json = { fired: [] };
      const seen: Json = {};
      const asked: Json[] = [];
      const options = {
        root, settings: {}, now: NOW, run, home: dir, machine, templates: join(dir, "templates"), worktreesRoot: join(dir, "worktrees"),
        onFire: async (request: Json) => { asked.push(request); return { decision: "dc_auto0001", task: "FOLD-1" }; },
        ownsTask: (_automation: Json, ref: string) => ref === "FOLD-1",
      };
      await automationsPass({ ...options, folder, seen, report });
      expect(report.fired).toEqual([{ folder, automation: "FOLD-A1", task: "FOLD-1", why: "time" }]);
      // What it asked for, in its own words and its own launch; the Task is the judge's to create.
      expect(asked).toMatchObject([{ title: "Nightly  build ", prompt: "do it", space: "alpha", mode: "here", agent: "codex", why: "time" }]);
      const store = openStore(root, locate(root, folder));
      expect(store.data.tasks).toEqual([]);
      const automation = store.data.automations[0];
      expect(automation.next_run).toBeGreaterThan(NOW);
      expect(automation.last_task).toBe("FOLD-1");
      store.close(false);
      // Its time moved on: nothing fires again.
      const again: Json = { fired: [] };
      await automationsPass({ ...options, folder, seen, report: again });
      expect(again.fired).toEqual([]);

      // An event it hears: a task that became ready since the last look fires it once.
      seed(root, folder, {
        next: 2,
        tasks: [{ id: 1, title: "Ship it", prompt: "", mode: "here", state: "ready", created_at: 1, agents: [], depends_on: [] }],
        automations: [{ ...EVENT_AUTO, space: "alpha" }], auto_next: 3,
      });
      const fired: Json = { fired: [] };
      const asked2: Json[] = [];
      await automationsPass({ ...options, folder, report: fired, ownsTask: () => false,
        seen: { _init: true, "1": { state: "todo", status: "todo", needs: null, attention: null, quiet: null, stalled: false } },
        onFire: async (request: Json) => { asked2.push(request); return { decision: "dc_auto0002", task: "FOLD-2" }; } });
      expect(fired.fired).toEqual([{ folder, automation: "FOLD-A2", task: "FOLD-2", why: "ready: FOLD-1" }]);
      expect(asked2[0].prompt).toContain("Set off by: task FOLD-1 (Ship it) is ready, in this folder.");
      // The Task the judge created for it is its own: it never sets it off again.
      seed(root, folder, {
        next: 3,
        tasks: [
          { id: 1, title: "Ship it", prompt: "", mode: "here", state: "ready", created_at: 1, agents: [], depends_on: [] },
          { id: 2, title: "On ready", prompt: "", mode: "here", state: "ready", created_at: 2, agents: [], depends_on: [] },
        ],
        automations: [{ ...EVENT_AUTO, space: "alpha" }], auto_next: 4,
      });
      const third: Json = { fired: [] };
      await automationsPass({ ...options, folder, report: third, ownsTask: (_automation: Json, ref: string) => ref === "FOLD-2",
        seen: { _init: true, "1": { state: "ready", status: "ready", needs: null, attention: null, quiet: null, stalled: false }, "2": { state: "running", status: "working", needs: null, attention: null, quiet: null, stalled: false } } });
      expect(third.fired).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a paused automation, and one turned off in Settings, fire nothing", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seed(root, folder, { tasks: [], automations: [{ ...AUTO, space: "alpha", next_run: NOW - 1000, paused: true }], auto_next: 2 });
      const report: Json = { fired: [] };
      await automationsPass({
        root, settings: {}, now: NOW, run, home: dir, machine, templates: join(dir, "templates"), worktreesRoot: join(dir, "worktrees"),
        folder, seen: {}, report, onFire: async () => { throw new Error("a paused automation asks nothing"); },
      });
      expect(report.fired).toEqual([]);

      seed(root, folder, { tasks: [], automations: [{ ...AUTO, space: "alpha", next_run: NOW - 1000 }], auto_next: 2 });
      const quiet: Json = { fired: [] };
      await automationsPass({
        root, settings: { everywhere: { automations: { enabled: false } } }, now: NOW, run, home: dir, machine,
        templates: join(dir, "templates"), worktreesRoot: join(dir, "worktrees"), folder, seen: {}, report: quiet,
        onFire: async () => { throw new Error("an automation that is off asks nothing"); },
      });
      expect(quiet.fired).toEqual([]);
      // Its time still moved on while it was off, so it doesn't fire a burst when turned back on.
      const off = openStore(root, locate(root, folder));
      expect(off.data.automations[0].next_run).toBeGreaterThan(NOW);
      off.close(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("an automation that fires on the service", () => {
  test("writes an input, the judge decides, and the service's own spawn path creates the Task", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-auto-judge-"));
    try {
      const folder = join(dir, "folder");
      mkdirSync(folder, { recursive: true });
      const realFolder = realpathSync(folder);
      // A Task runs in a git repository; the service checks the directory it is told to spawn in.
      const git = (args: string[]) => Bun.spawnSync([Bun.which("git") ?? "git", ...args], { cwd: folder });
      git(["init", "-q", "-b", "main"]);
      writeFileSync(join(folder, "README.md"), "a repo\n");
      git(["add", "README.md"]);
      git(["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "init"]);
      const calls: string[][] = [];
      const service = new CollieService({
        stateDir: join(dir, "state"), ruleset,
        agent: { run: async (args: string[]) => {
          calls.push([...args]);
          if (args[0] === "list") return [];
          if (args[0] === "add") return { ref: "FOLD-1" };
          if (args[0] === "start" || args[0] === "release") return { ok: true };
          return { ref: "FOLD-1", state: "ready", started_at: 1, ready_at: 2,
            evidence: { summary: "done", details: "- x", commits: { list: [] }, proof: { id: "proof-1", title: "proof" } } };
        } },
        workspaces: { alpha: { folder: realFolder } },
        taskStore: { dir: join(dir, "tasks") },
        decide: judge(() => ({ decision: null, request: null, message: null })),
      });
      seedList(storeRoot(join(dir, "tasks"), service.db), realFolder, {
        version: 1, folder: realFolder, kind: "folder", name: "folder", prefix: "FOLD", next: 1, tasks: [],
        automations: [{ ...AUTO, space: "alpha", on: null, match: null }], auto_next: 2,
      });

      await service.autoCommand(["run-now", "A1"], { cwd: folder });

      // The automation wrote an input in its own words, with the launch it asks for.
      const input = service.ledger.inputs.find((message: Json) => message.source === "automation")!;
      expect(input).toMatchObject({
        title: "Nightly  build ", content: "do it", repodir: realFolder,
        intent: { kind: "build", mode: "here", agent: "codex" },
      });
      // The judge spawned; the service's own spawn path created the Task, launched as asked.
      const add = calls.find((call) => call[0] === "add")!;
      expect(add).toContain("--here");
      expect(add[add.indexOf("--agent") + 1]).toBe("codex");
      // …and the ledger says which automation's input this Task came from, so it never sets that
      // automation off again.
      const spawned = service.ledger.decisions.find((decision: Json) => decision.run?.task_ref === "FOLD-1")!;
      const fired = service.ledger.factOf("input", spawned.input_ref);
      expect(fired.source).toBe("automation");
      expect(String(fired.key).startsWith(`automation:${AUTO.id}:`)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
