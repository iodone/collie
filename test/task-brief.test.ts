import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { brief, closingLine, feedbackOn, handoff, notes, notesPart, settingsBlock, whereLine } from "../kernel/task-brief.ts";

// The brief is the first thing an agent reads, and it is compared byte for byte with the answers recorded for fixed inputs (test/goldens/brief.json, captured once).
const REPO = new URL("../", import.meta.url).pathname;
// The answers for these fixed inputs, captured once in test/goldens/.
const recorded = JSON.parse(readFileSync(new URL("./goldens/brief.json", import.meta.url), "utf8"));

const SETTINGS = { tasks: { worktrees: false }, driver: { agent: "claude", model: "sonnet" } };
const TASK = {
  id: 1, title: "Deliver the thing", prompt: "Make it work", mode: "here", state: "todo",
  created_at: 1, space: "alpha", worktree: null, branch: null, base: null,
  start_notes: "Read the README", finish_notes: "", agents: [],
};
const WORKTREE = { ...TASK, mode: "worktree", worktree: "/wt/x", branch: "task/1-x", base: "main", finish_notes: "a\nb" };
const base = { settings: SETTINGS, folder: "/repo/collie", space: "alpha", ref: "FOLD-1", instructions: "WORKER INSTRUCTIONS", browserLine: " BROWSER LINE" };

describe("task brief", () => {
  test("a task's agent starts with the vendored command's brief", () => {
    expect(brief({ ...base, task: TASK, argv: ["claude"] })).toBe(recorded.brief);
  });

  test("a worktree task's brief says where it works, and a codex agent how to reach Herdr", () => {
    expect(brief({ ...base, task: WORKTREE, argv: ["codex", "--no-daemon"] })).toBe(recorded.brief_worktree);
  });

  test("an agent taking over gets the handoff, with or without the previous session's log", () => {
    expect(handoff({ ...base, task: TASK, prev: { agent: "claude", log: "/tmp/log.jsonl" }, argv: ["claude"] })).toBe(recorded.handoff);
    expect(handoff({ ...base, task: TASK, prev: { agent: "codex" }, argv: ["codex"] })).toBe(recorded.handoff_no_log);
  });

  test("no feedback offer, no feedback line", () => {
    const off = { ...SETTINGS, everywhere: { agents: { feedback: false } } };
    expect(brief({ ...base, settings: off, task: TASK, argv: ["claude"] })).toBe(recorded.brief_no_feedback);
    expect(feedbackOn(off, "alpha")).toBe(false);
    expect(feedbackOn({ ...off, spaces: { alpha: { agents: { feedback: true } } } }, "alpha")).toBe(true);
    expect(feedbackOn({}, "alpha")).toBe(true);
  });

  test("notes are the task's own, else the folder's", () => {
    expect(notes({ settings: { everywhere: { tasks: { start_notes: "From settings" } } }, folder: "/f", task: TASK, which: "start" })).toBe("Read the README");
    expect(notes({ settings: { everywhere: { tasks: { start_notes: "From settings" } } }, folder: "/f", task: { ...TASK, start_notes: "" }, which: "start" })).toBe("From settings");
    expect(notes({ settings: {}, folder: "/f", task: TASK, which: "finish" })).toBe("");
    expect(notesPart("Before you start", "one line")).toBe("Before you start: one line");
    expect(notesPart("Before you start", "two\nlines")).toBe("Before you start:\ntwo\nlines");
    expect(notesPart("Before you start", "")).toBe("");
  });

  test("a worktree task is told where it works; one without is not", () => {
    expect(whereLine(WORKTREE)).toBe("You work in /wt/x on branch task/1-x, from main, which it merges into.");
    expect(whereLine({ ...WORKTREE, base: null })).toBe("You work in /wt/x on branch task/1-x.");
    expect(whereLine(TASK)).toBe("");
  });

  test("the closing line names the folder only when the agent is not standing in it", () => {
    const line = closingLine({ ref: "FOLD-1", folder: "/repo/my folder", task: TASK, argv: ["claude"], feedback: false, browserLine: "" });
    expect(line).toContain("collie task ready FOLD-1 --json --summary");
    expect(line).not.toContain("--folder");
    // A worktree task works beside its list, so its command names the folder, quoted for a shell.
    const worktree = closingLine({ ref: "FOLD-1", folder: "/repo/my folder", task: WORKTREE, argv: ["claude"], feedback: false, browserLine: "" });
    expect(worktree).toContain("collie task ready FOLD-1 --json --folder '/repo/my folder'");
    expect(line).not.toContain("Shepherdr itself misbehaving");
    expect(line).not.toContain("sandbox_permissions");
  });

  test("the settings block says who set what", () => {
    const block = settingsBlock({ settings: SETTINGS, folder: "/repo/collie", space: "alpha", task: TASK, argv: ["claude"] });
    const [head, ...rows] = block.split("\n");
    expect(head).toBe("Settings: (from the task configuration; where the brief above says otherwise, it wins)");
    // The argv the brief was built for decides the line; without one, Settings' driver does.
    expect(rows[0]).toBe("- Agent: claude");
    // A driver set in a layer (not at the root, which is no layer) shapes the line when no argv does.
    const layered = { everywhere: { driver: { agent: "claude", model: "sonnet" } } };
    expect(settingsBlock({ settings: layered, folder: "/repo/collie", space: "alpha", task: TASK }).split("\n")[1])
      .toBe("- Agent: claude, model sonnet (your setting everywhere)");
    expect(rows.at(-1)).toContain("- Proof: ");
  });
});
