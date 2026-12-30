import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  askingSentence, askReason, backgroundJobs, lastQuestion, lastWords, logReader, openTool, ownLine, ownWork, permissionWords, spoken,
} from "../plugins/agent/words.ts";
import type { Json } from "../plugins/agent/provider.ts";

// Why a task waits, read from its agents' logs: the ported reader is compared with the answers recorded for fixed logs, which it also wrote (test/goldens/words, captured once).
const dir = join(import.meta.dir, "goldens", "words");
const recorded = JSON.parse(readFileSync(join(dir, "answers.json"), "utf8").replaceAll("{DIR}", dir));
const { now, paths, progress, stale_progress: staleProgress } = recorded.fixtures;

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

describe("what an agent's log says about why its task waits", () => {
  test("its words, and the question they ask", () => {
    expect({
      plain: spoken("hi <hc no-reply/> there"),
      news: spoken("<herdr-news task=\"FOLD-1\" event=\"ready\">x</herdr-news> done"),
      from: spoken("<hc from=\"t2\"/>hello"),
      empty: spoken("<no-reply>"),
      none: spoken(null),
    }).toEqual(recorded.spoken);
    expect({
      plain: askingSentence("All done. Waiting for your go on the screenshot?"),
      short: askingSentence("I'll take the window 30s to test the menu. Go?"),
      none: askingSentence("Nothing to ask here."),
      long: askingSentence("A very long sentence that goes on and on and on and on and on and on. Go?"),
    }).toEqual(recorded.asking_sentence);
    expect(Object.fromEntries(NAMES.map((name) => [name, lastQuestion(task(name))]))).toEqual(recorded.last_question);
  });

  test("its own status line, and its last words", () => {
    expect({
      set: ownLine(task("plain", { progress })),
      stale: ownLine(task("plain", { progress: staleProgress })),
      by_herdr: ownLine(task("plain", { progress: { ...progress, by: "herdr" } })),
      none: ownLine(task("plain")),
      after_person: ownLine(task("person_last", { progress })),
    }).toEqual(recorded.own_line);
    expect(Object.fromEntries(NAMES.map((name) => [name, lastWords(task(name))]))).toEqual(recorded.last_words);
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
      .toEqual(recorded.permission_words);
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
    }).toEqual(recorded.ask_reason);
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
    }).toEqual(recorded.own_work);
    expect(Object.fromEntries(NAMES.map((name) => [name, backgroundJobs(paths[name], now)]))).toEqual(recorded.background_jobs);
    expect(Object.fromEntries(NAMES.map((name) => [name, openTool(paths[name], now)]))).toEqual(recorded.open_tool);
  });

  test("the reader the status projection takes answers from the same log", () => {
    const read = logReader({ task: task("tool_open"), now, home: dir });
    expect(read.askReason(live({ status: { state: "blocked" } }))).toBe("Run: npm test");
    expect(read.ownWork([live()])).toBe(true);
    expect(read.ownLine()).toBeNull();
    expect(read.lastWords()).toBe(recorded.last_words.tool_open);
    // A helper of its own at work keeps a quiet worker on its own work; a question does not.
    const helper = live({ address: "t2", parent: "t1", status: { state: "working" }, labels: { "herdr.role": "reviewer", "herdr.task": "fold#1" } });
    expect(logReader({ task: task("plain"), now, home: dir, helpers: [helper] }).ownWork([live()])).toBe(false);
    expect(logReader({ task: task("no_question"), now, home: dir, helpers: [helper] }).ownWork([live()])).toBe(true);
  });

  test("a Claude user-line task notification ends its background job", () => {
    const tmp = mkdtempSync(join(tmpdir(), "collie-words-"));
    try {
      const log = join(tmp, "claude.jsonl");
      const at = Date.parse("2026-12-01T10:05:00.000Z");
      writeFileSync(log, [
        { type: "user", timestamp: "2026-12-01T10:00:00.000Z", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "Command running in background with ID: abc123" }] } },
        { type: "user", timestamp: "2026-12-01T10:05:00.000Z", message: { content: "<task-notification><task-id>abc123</task-id><status>completed</status></task-notification>" } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      expect(backgroundJobs(log, at + 1000)).toEqual([{}, at]);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  test("a Codex user_message task notification ends its background job", () => {
    const tmp = mkdtempSync(join(tmpdir(), "collie-words-"));
    try {
      const log = join(tmp, "codex.jsonl");
      const at = Date.parse("2026-12-01T10:05:00.000Z");
      writeFileSync(log, [
        { type: "user", timestamp: "2026-12-01T10:00:00.000Z", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "Command running in background with ID: abc123" }] } },
        { type: "event_msg", timestamp: "2026-12-01T10:05:00.000Z", payload: { type: "user_message", message: "<task-notification><task-id>abc123</task-id><status>completed</status></task-notification>" } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      expect(backgroundJobs(log, at + 1000)).toEqual([{}, at]);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  test("an assistant message carrying a task notification does not end its background job", () => {
    const tmp = mkdtempSync(join(tmpdir(), "collie-words-"));
    try {
      const log = join(tmp, "omp.jsonl");
      const at = Date.parse("2026-12-01T10:00:00.000Z");
      const start = { type: "user", timestamp: "2026-12-01T10:00:00.000Z", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "Command running in background with ID: abc123" }] } };
      const notice = "<task-notification><task-id>abc123</task-id><status>completed</status></task-notification>";
      writeFileSync(log, [
        start,
        { type: "message", timestamp: "2026-12-01T10:05:00.000Z", message: { role: "assistant", content: [{ type: "text", text: notice }] } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      expect(backgroundJobs(log, at + 1000)).toEqual([{ abc123: at }, 0]);
      // The user line of the same shape is the notice, and does end it.
      writeFileSync(log, [
        start,
        { type: "message", timestamp: "2026-12-01T10:05:00.000Z", message: { role: "user", content: notice } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      expect(backgroundJobs(log, at + 1000)).toEqual([{}, Date.parse("2026-12-01T10:05:00.000Z")]);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  test("a Claude user-line task notification after a question closes it", () => {
    const tmp = mkdtempSync(join(tmpdir(), "collie-words-"));
    try {
      const log = join(tmp, "claude.jsonl");
      const entries = [
        { type: "user", timestamp: "2026-12-01T10:00:00.000Z", message: { content: "go" } },
        { type: "assistant", timestamp: "2026-12-01T10:01:00.000Z", message: { content: [{ type: "text", text: "Should I continue?" }] } },
      ];
      writeFileSync(log, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      const taskAt = (over: Json = {}) => task("claude", { agents: [{ address: "t1", agent: "claude", log }], ...over });
      expect(lastQuestion(taskAt())).toContain("Should I continue?");
      writeFileSync(log, [...entries,
        { type: "user", timestamp: "2026-12-01T10:02:00.000Z", message: { content: "<task-notification><task-id>abc</task-id><status>completed</status></task-notification>" } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      expect(lastQuestion(taskAt())).toBeNull();
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  test("omp and pi tool calls and message entries read as words", () => {
    expect(permissionWords("bash", { command: "bun test" }, "/repo/collie")).toBe("Run: bun test");
    expect(permissionWords("read", { path: "/repo/collie/a.ts" }, "/repo/collie")).toBe("Read a.ts");
    expect(permissionWords("edit", { path: "/repo/collie/a.ts" }, "/repo/collie")).toBe("Edit a.ts");
    expect(permissionWords("grep", { pattern: "TODO" }, "/repo/collie")).toBe("Search for TODO");
    expect(permissionWords("web_search", { query: "collie" }, "/repo/collie")).toBe("Search the web: collie");
    const tmp = mkdtempSync(join(tmpdir(), "collie-words-"));
    try {
      const log = join(tmp, "sess.jsonl");
      writeFileSync(log, [
        { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "bun test" } }] } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      expect(askReason({ task: task("omp", { agents: [{ address: "t1", agent: "omp", at: now, log }] }), address: "t1" }))
        .toBe("Run: bun test");
      writeFileSync(log, [
        { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "ask", arguments: { i: "Which branch?" } }] } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      expect(askReason({ task: task("omp", { agents: [{ address: "t1", agent: "omp", at: now, log }] }), address: "t1" }))
        .toBe("Question for you");
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
});
