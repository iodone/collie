import { describe, expect, test } from "bun:test";
import { vendorPresent } from "./vendor.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupNews, minutes, newsEvent, newsLine, stallOf } from "../kernel/news.ts";
import { activity } from "../plugins/agent/news.ts";
import { slugOf, storePath, storeRoot, type Json } from "../plugins/task/store.ts";
import { digest, LABEL, rows } from "../kernel/assistant-settings.ts";
import { autopilotOf } from "../plugins/autopilot/state.ts";
import { newsPass } from "../service/flows/task-news.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

// What Herdr tells a space's Assistant: this test runs the vendored command on fixed tasks and
// views (test/vendor-news.py) and compares the ported words, events and stalls with it.
// The vendored command's answer for fixed inputs, where it can be run: without it these
// comparisons are skipped (npm run test:baseline runs them).
const vendor = vendorPresent ? JSON.parse(spawnSync("python3", [new URL("./vendor-news.py", import.meta.url).pathname], {
  cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}).stdout) : {};
const NOW = vendor.now as number;

const task = (over: Json = {}): Json => ({
  id: 1, title: "  Ship   the  thing ", state: "running", prompt: "", space: "alpha",
  summary: null, agents_md: null, progress: null, backup: null, back: null, retry: null,
  started_at: NOW - 3_600_000, created_at: NOW - 3_600_000, agents: [], archived: null, ...over,
});
const VIEWS: Record<string, Json> = {
  ready: { status: "ready", needs: null, why: null },
  done: { status: "done", needs: null, why: null },
  needs: { status: "needs", needs: "reply", why: "Waiting for your go on the screenshot?" },
  needs_none: { status: "needs", needs: null, why: null },
  stopped: { status: "needs", needs: "stopped", why: "Agent stopped" },
  provider: { status: "needs", needs: "provider", why: "Out of allowance until 5pm" },
  couldnt: { status: "needs", needs: "attention", why: "Couldn't start: no machine" },
  working: { status: "working", needs: null, why: null },
  todo: { status: "todo", needs: null, why: null },
};
const REF = "FOLD-1";
const line = (t: Json, view: Json, event: string, words?: string) => newsLine({ ref: REF, task: t, view, event, words });

describe.skipIf(!vendorPresent)("what Herdr tells a space's Assistant", () => {
  test("the line, the event and a backup's words are the vendored command's", () => {
    expect(Object.fromEntries([0, 0.5, 1, 5, 59, 60, 90, 120, 200].map((n) => [String(n), minutes(n)]))).toEqual(vendor.minutes);
    const backup = task({ backup: { from: "claude", to: "codex", why: "Out of allowance" } });
    expect({
      ready: line(task({ summary: "It works", agents_md: "Use pnpm" }), VIEWS.ready, "ready"),
      ready_plain: line(task(), VIEWS.ready, "ready"),
      needs: line(task(), VIEWS.needs, "needs-you"),
      needs_default: line(task(), VIEWS.needs_none, "needs-you"),
      failed: line(task(), VIEWS.stopped, "failed"),
      stalled: line(task(), VIEWS.working, "stalled", "went quiet: nothing for 25 min"),
      working_again: line(task(), VIEWS.working, "working-again"),
      working_again_why: line(task({ back: { why: "its agent took it up" } }), VIEWS.working, "working-again"),
      backup: line(backup, VIEWS.working, "backup", backupNews(backup)),
      done: line(task(), VIEWS.done, "done"),
      escaped: line(task({ title: 'Fix <b> & "quotes"' }), VIEWS.ready, "ready"),
    }).toEqual(vendor.news_line);
    expect(Object.fromEntries(Object.entries(VIEWS).map(([name, view]) => [name, newsEvent(view)]))).toEqual(vendor.event);
    expect({
      codex: backupNews(task({ backup: { from: "claude", to: "codex", why: "Out of allowance" } })),
      other: backupNews(task({ backup: { from: "claude", to: "gemini", why: "Signed out" } })),
    }).toEqual(vendor.backup_news);
  });

  test("a Working task that went quiet, or is far past its own time, is the vendored command's", () => {
    const live = [{ status_ms: NOW - 1000 }];
    const stall = (t: Json, view: Json, agents: Json[] = []) => stallOf({ task: t, view, last: activity(t, agents, NOW), now: NOW });
    expect({
      quiet: stall(task(), VIEWS.working),
      not_working: stall(task(), VIEWS.ready),
      retry: stall(task({ retry: { address: "t1" } }), VIEWS.working),
      late: stall(task({ progress: { left: 30 * 60_000, at: NOW - 120 * 60_000 } }), VIEWS.working, live),
      on_time: stall(task({ progress: { left: 30 * 60_000, at: NOW - 40 * 60_000 } }), VIEWS.working, live),
      just_started: stall(task({ started_at: NOW - 1000, agents: [{ at: NOW - 1000 }] }), VIEWS.working),
    }).toEqual(vendor.stall);
  });
});

describe.skipIf(!vendorPresent)("the news pass", () => {
  const sandbox = () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-news-"));
    mkdirSync(join(dir, "folder"), { recursive: true });
    mkdirSync(join(dir, "tasks"), { recursive: true });
    return { root: storeRoot(join(dir, "tasks")), folder: join(dir, "folder"), dir };
  };
  const coordinator = {
    address: "c1", state: "live", turn: 7, template: "coordinator", status: { state: "idle" },
    foreground: { name: "claude" }, labels: { "herdr.space": "alpha", "herdr.role": "coordinator", "herdr.chat.read": "7" },
  };
  const hc = (calls: string[][]): RuntimeRunner => async (_file, args) => {
    calls.push(args);
    if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.role=coordinator") || args.length === 1 ? [coordinator] : [] });
    if (args[0] === "get") return JSON.stringify(args[1] === "c1" ? coordinator : { state: "dead" });
    return "";
  };
  const seed = (root: Json, folder: string, tasks: Json[]): void => {
    writeFileSync(storePath(root, folder).path, JSON.stringify({
      version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 3, tasks,
    }));
  };

  test("a change is told once, as one message to the Space's Assistant, once it has settled", async () => {
    const { root, folder, dir } = sandbox();
    try {
      const calls: string[][] = [];
      const run = hc(calls);
      // Its Assistant was told its settings already: the settings pass has nothing to add.
      const settings = {};
      const told = digest(rows({ space: "alpha", d: settings, auto: autopilotOf({ root, space: "alpha", cfg: settings, now: NOW }) }));
      coordinator.labels = { ...coordinator.labels, [LABEL]: told };
      const options = { root, run, home: dir, settings, screen: async () => "" };
      const ready = { id: 1, title: "Ship it", prompt: "", mode: "here", state: "ready", space: "alpha", created_at: 1, started_at: 1, agents: [], depends_on: [] };
      // A task with no space is nobody's news.
      const orphan = { ...ready, id: 2, title: "Orphan", space: null };
      seed(root, folder, [ready, orphan]);
      // The first look only notes how its tasks are: old news isn't news.
      const first = await newsPass({ ...options, now: NOW });
      expect(first.news).toEqual([]);
      expect([first.settings_error, first.reactions_error]).toEqual([undefined, undefined]);
      expect(existsSync(join(root.dir, ".news.json"))).toBe(true);
      expect(calls.some((call) => call[0] === "send")).toBe(false);

      seed(root, folder, [{ ...ready, state: "done", done_at: NOW, done_by: "human" }, orphan]);
      // Queued, not sent: a line waits for the others of the same moment.
      const queued = await newsPass({ ...options, now: NOW + 1000 });
      expect(queued.news).toEqual([]);
      const state = JSON.parse(readFileSync(join(root.dir, ".news.json"), "utf8"));
      expect(state.outbox).toHaveLength(1);
      expect(state.outbox[0]).toMatchObject({ key: `${slugOf(root, folder)}#1`, space: "alpha", event: "done", status: "done" });

      const sent = await newsPass({ ...options, now: NOW + 7000 });
      expect(sent.news).toEqual([{ to: "c1", lines: [state.outbox[0].text] }]);
      expect(sent.news[0].lines[0]).toBe('<herdr-news task="FOLD-1" event="done">FOLD-1 is done (Ship it)</herdr-news>');
      expect(calls.some((call) => call[0] === "send" && call[1] === "c1")).toBe(true);
      // Kept for the main machine's overview, and the Assistant read before it stays read.
      expect(JSON.parse(readFileSync(join(root.dir, ".newslog.json"), "utf8"))[0]).toMatchObject({ space: "alpha", to: "c1", folder: "folder" });
      const after = JSON.parse(readFileSync(join(root.dir, ".news.json"), "utf8"));
      expect(after.outbox).toEqual([]);
      expect(after.quiet.c1).toMatchObject({ turn: 7 });
      // Told once: the next pass has nothing to say.
      expect((await newsPass({ ...options, now: NOW + 20_000 })).news).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
