import { describe, expect, test } from "bun:test";
import { vendorPresent } from "./vendor.ts";
import { spawnSync } from "node:child_process";
import {
  askingSentence, askReason, backgroundJobs, lastQuestion, lastWords, logReader, openTool, ownLine, ownWork, permissionWords, spoken,
} from "../plugins/agent/words.ts";
import type { Json } from "../plugins/agent/provider.ts";

// Why a task waits, read from its agents' logs: this test runs the vendored command on fixed logs
// (test/vendor-words.py, which also writes them) and compares the ported reader with it.
// The vendored command's answer for fixed inputs, where it can be run: without it these
// comparisons are skipped (npm run test:baseline runs them).
const vendor = vendorPresent ? JSON.parse(spawnSync("python3", [new URL("./vendor-words.py", import.meta.url).pathname], {
  cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}).stdout) : {};
const { dir, now, paths, progress, stale_progress: staleProgress } = vendor.fixtures ?? { dir: "", now: 0, paths: [], progress: {}, stale_progress: {} };

const task = (name: string, over: Json = {}): Json => ({
  id: 1, state: "running", started_at: now - 3_600_000, created_at: now - 3_600_000,
  agents: [{ address: "t1", agent: "claude", at: now - 3_600_000, log: paths[name] }],
  progress: null, worktree: null, folder: "/repo/collie", ...over,
});
const live = (over: Json = {}): Json => ({
  address: "t1", state: "live", status: { state: "idle" }, foreground: { name: "claude" },
  labels: { "herdr.task": "fold#1", "herdr.role": "worker" }, ...over,
});
const NAMES = Object.keys(paths);

describe.skipIf(!vendorPresent)("what an agent's log says about why its task waits", () => {
  test("its words, and the question they ask", () => {
    expect({
      plain: spoken("hi <hc no-reply/> there"),
      news: spoken("<herdr-news task=\"FOLD-1\" event=\"ready\">x</herdr-news> done"),
      from: spoken("<hc from=\"t2\"/>hello"),
      empty: spoken("<no-reply>"),
      none: spoken(null),
    }).toEqual(vendor.spoken);
    expect({
      plain: askingSentence("All done. Waiting for your go on the screenshot?"),
      short: askingSentence("I'll take the window 30s to test the menu. Go?"),
      none: askingSentence("Nothing to ask here."),
      long: askingSentence("A very long sentence that goes on and on and on and on and on and on. Go?"),
    }).toEqual(vendor.asking_sentence);
    expect(Object.fromEntries(NAMES.map((name) => [name, lastQuestion(task(name))]))).toEqual(vendor.last_question);
  });

  test("its own status line, and its last words", () => {
    expect({
      set: ownLine(task("plain", { progress })),
      stale: ownLine(task("plain", { progress: staleProgress })),
      by_herdr: ownLine(task("plain", { progress: { ...progress, by: "herdr" } })),
      none: ownLine(task("plain")),
      after_person: ownLine(task("person_last", { progress })),
    }).toEqual(vendor.own_line);
    expect(Object.fromEntries(NAMES.map((name) => [name, lastWords(task(name))]))).toEqual(vendor.last_words);
  });

  test("what a permission is for, and why a blocked agent waits", () => {
    const cases: Record<string, [string, Json]> = {
      bash: ["Bash", { command: "npm test" }],
      bash_list: ["Bash", { command: ["npm", "run", "test"] }],
      write: ["Write", { file_path: "/repo/collie/src/a.ts" }],
      write_home: ["Write", { file_path: `${dir}/notes.md` }],
      edit: ["Edit", { file_path: "/elsewhere/deep/file.ts" }],
      glob: ["Glob", { pattern: "**/*.ts" }],
      fetch: ["WebFetch", { url: "https://github.com/a/b" }],
      search: ["WebSearch", { query: "collie" }],
      mcp: ["mcp__linear__create_issue", {}],
      unknown: ["Weird", {}],
      none: ["", {}],
    };
    expect(Object.fromEntries(Object.entries(cases).map(([name, [tool, value]]) => [name, permissionWords(tool, value, "/repo/collie", dir)])))
      .toEqual(vendor.permission_words);
    expect({
      auth: askReason({ task: task("plain"), address: "t1", kind: "auth" }),
      req_bash: askReason({ task: task("plain"), address: "t1", req: { tool_name: "Bash", tool_input: { command: "npm test" }, cwd: "/repo/collie" } }),
      open_tool: askReason({ task: task("tool_open"), address: "t1" }),
      plan: askReason({ task: task("plan_open"), address: "t1" }),
      question_tool: askReason({ task: task("question_tool"), address: "t1" }),
      codex_tool: askReason({ task: task("codex_tool"), address: "t1" }),
      done_tool: askReason({ task: task("tool_done"), address: "t1" }),
      permission_msg: askReason({ task: task("plain"), address: "t1", kind: "permission", msg: "approve Bash: npm test" }),
      nothing: askReason({ task: task("plain"), address: "t1" }),
    }).toEqual(vendor.ask_reason);
  });

  test("its own work in the background, and the tool call it left open", () => {
    expect({
      bg_running: ownWork({ task: task("bg_running"), live: [live()], home: dir, now }),
      bg_ended: ownWork({ task: task("bg_ended"), live: [live()], home: dir, now }),
      tool_open: ownWork({ task: task("tool_open"), live: [live()], home: dir, now }),
      tool_done: ownWork({ task: task("tool_done"), live: [live()], home: dir, now }),
      waits_on: ownWork({ task: task("plain", { progress }), live: [live()], home: dir, now }),
      waits_on_stale: ownWork({ task: task("plain", { progress: staleProgress }), live: [live()], home: dir, now }),
      asks_person: ownWork({ task: task("plain"), live: [live()], home: dir, now }),
      codex_running: ownWork({ task: task("codex_running"), live: [live()], home: dir, now }),
      codex_exited: ownWork({ task: task("codex_exited"), live: [live()], home: dir, now }),
      blocked: ownWork({ task: task("bg_running"), live: [live({ status: { state: "blocked" } })], home: dir, now }),
      reviewer: ownWork({ task: task("bg_running"), live: [live({ labels: { "herdr.role": "reviewer", "herdr.task": "fold#1" } })], home: dir, now }),
    }).toEqual(vendor.own_work);
    expect(Object.fromEntries(NAMES.map((name) => [name, backgroundJobs(paths[name], now)]))).toEqual(vendor.background_jobs);
    expect(Object.fromEntries(NAMES.map((name) => [name, openTool(paths[name], now)]))).toEqual(vendor.open_tool);
  });

  test("the reader the status projection takes answers from the same log", () => {
    const read = logReader({ task: task("tool_open"), now, home: dir });
    expect(read.askReason(live({ status: { state: "blocked" } }))).toBe("Run: npm test");
    expect(read.ownWork([live()])).toBe(true);
    expect(read.ownLine()).toBeNull();
    expect(read.lastWords()).toBe(vendor.last_words.tool_open);
    // A helper of its own at work keeps a quiet worker on its own work; a question does not.
    const helper = live({ address: "t2", parent: "t1", status: { state: "working" }, labels: { "herdr.role": "reviewer", "herdr.task": "fold#1" } });
    expect(logReader({ task: task("plain"), now, home: dir, helpers: [helper] }).ownWork([live()])).toBe(false);
    expect(logReader({ task: task("no_question"), now, home: dir, helpers: [helper] }).ownWork([live()])).toBe(true);
  });
});
