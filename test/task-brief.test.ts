import { describe, expect, test } from "bun:test";
import { vendorPresent } from "./vendor.ts";
import { spawnSync } from "node:child_process";
import { brief, closingLine, feedbackOn, handoff, notes, notesPart, settingsBlock, whereLine } from "../kernel/task-brief.ts";

// The brief is the first thing an agent reads, and it is compared byte for byte: this test runs the
// vendored command on fixed inputs (test/vendor-brief.py) and asks the port for the same words.
const REPO = new URL("../", import.meta.url).pathname;
// The vendored command's answer for fixed inputs, where it can be run: without it these
// comparisons are skipped (npm run test:baseline runs them).
const vendor = vendorPresent ? JSON.parse(spawnSync("python3", [new URL("./vendor-brief.py", import.meta.url).pathname], {
  cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
}).stdout) : {};

const SETTINGS = { tasks: { worktrees: false }, driver: { agent: "claude", model: "sonnet" } };
const TASK = {
  id: 1, title: "Deliver the thing", prompt: "Make it work", mode: "here", state: "todo",
  created_at: 1, space: "alpha", worktree: null, branch: null, base: null,
  start_notes: "Read the README", finish_notes: "", agents: [],
};
const WORKTREE = { ...TASK, mode: "worktree", worktree: "/wt/x", branch: "task/1-x", base: "main", finish_notes: "a\nb" };
const base = { settings: SETTINGS, folder: "/repo/collie", space: "alpha", ref: "FOLD-1", instructions: "WORKER INSTRUCTIONS", browserLine: " BROWSER LINE" };

describe.skipIf(!vendorPresent)("task brief", () => {
  test("a task's agent starts with the vendored command's brief", () => {
    expect(brief({ ...base, task: TASK, argv: ["claude"] })).toBe(vendor.brief);
  });

  test("a worktree task's brief says where it works, and a codex agent how to reach Herdr", () => {
    expect(brief({ ...base, task: WORKTREE, argv: ["codex", "--no-daemon"] })).toBe(vendor.brief_worktree);
  });

  test("an agent taking over gets the handoff, with or without the previous session's log", () => {
    expect(handoff({ ...base, task: TASK, prev: { agent: "claude", log: "/tmp/log.jsonl" }, argv: ["claude"] })).toBe(vendor.handoff);
    expect(handoff({ ...base, task: TASK, prev: { agent: "codex" }, argv: ["codex"] })).toBe(vendor.handoff_no_log);
  });

  test("no feedback offer, no feedback line", () => {
    const off = { ...SETTINGS, everywhere: { agents: { feedback: false } } };
    expect(brief({ ...base, settings: off, task: TASK, argv: ["claude"] })).toBe(vendor.brief_no_feedback);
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

  test("the closing line names the folder the way a shell needs it", () => {
    const line = closingLine({ ref: "FOLD-1", folder: "/repo/my folder", task: TASK, argv: ["claude"], feedback: false, browserLine: "" });
    expect(line).toContain("collie task ready FOLD-1 --json --folder '/repo/my folder'");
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
