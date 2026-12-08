import { describe, expect, test } from "bun:test";
import { vendorPresent } from "./vendor.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { block, digest, LABEL, layers, notice, parseLabel, pickWords, resolveSettings, rows } from "../kernel/assistant-settings.ts";
import { autopilotLayers, directionOf, resolve, triggerOf } from "../kernel/autopilot.ts";
import { feedbackOn, feedbackRepo, GUIDE, OFF, reactionsOn, repoOf, scopeOf, told } from "../kernel/reactions.ts";
import { daysWords, parseDays, parseEvery, parseHhmm, triggerWords } from "../kernel/schedule.ts";
import { sessionNote, settingsPass } from "../plugins/agent/assistant-settings.ts";
import { reactionsPass } from "../plugins/agent/reactions.ts";
import { storeRoot } from "../plugins/task/store.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";
import type { Json } from "../plugins/agent/provider.ts";

// What an Assistant knows of the person's settings, and what every agent is taught about
// Reactions: this test runs the vendored command on fixed settings (test/vendor-settings.py) and
// compares the ported kernel with it, then drives the two passes.
// The vendored command's answer for fixed inputs, where it can be run: without it these
// comparisons are skipped (npm run test:baseline runs them).
const vendor = vendorPresent ? JSON.parse(spawnSync("python3", [new URL("./vendor-settings.py", import.meta.url).pathname], {
  cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}).stdout) : {};
const NOW = vendor.now as number;

const BASE: Json = { tasks: { worktrees: true, base: "main", start_notes: "Read the README", finish_notes: "" },
  driver: { agent: "codex", model: "gpt-5", effort: "high" }, agents: { reactions: true, feedback: true } };
const SETTINGS: Record<string, Json> = {
  empty: {},
  everywhere: { everywhere: BASE },
  machine: { everywhere: BASE, machines: { local: { tasks: { max_running: 3 }, driver: { agent: "claude" } } }, here: "local" },
  space: { everywhere: BASE, spaces: { alpha: { tasks: { worktrees: false, base: "" },
    agents: { reactions: false, feedback_repo: "https://github.com/iodone/collie.git" },
    autopilot: { every: "weekdays 9:00", direction: "Ship the  thing " } } } },
  old_reactions: { everywhere: { assistant: { reactions: false } } },
  argv_driver: { everywhere: { driver: { argv: ["/usr/local/bin/codex", "--no-daemon"] } } },
  notes_both: { everywhere: { tasks: { start_notes: "a", finish_notes: "b" } } },
};
const AUTO: Record<string, [boolean, string, string]> = {
  off: [false, "Every hour", ""], on: [true, "Weekdays at 9:00", "Ship the thing"], on_direction: [true, "Every 30 minutes", "Ship the thing"],
};
const STATE: Json = { version: 2, spaces: { alpha: { on: true } },
  everywhere: { every: { text: "daily 9:00", kind: "at", days: [0, 1, 2, 3, 4, 5, 6], times: ["09:00"] }, events: ["ready"] } };
const rowsOf = (name: string, space: string | null, auto: string) => rows({ space, d: SETTINGS[name], auto: AUTO[auto] });
// The probe's keys are Python's: None, and a list as "[0, 1]".
const pyKey = (value: string | null): string => (value === null ? "None" : value);
const pyList = (days: number[]): string => `[${days.join(", ")}]`;
const CASES: [string, string | null, string][] = [
  ["empty", null, "off"], ["everywhere", "alpha", "off"], ["machine", "alpha", "on"], ["space", "alpha", "on"],
  ["space", "alpha", "on_direction"], ["old_reactions", null, "off"], ["argv_driver", null, "off"], ["notes_both", null, "off"],
];

describe.skipIf(!vendorPresent)("what an Assistant knows of the person's settings", () => {
  test("the layers, the values that apply and an agent pick are the vendored command's", () => {
    expect(Object.fromEntries([["empty", null], ["machine", "alpha"], ["space", "alpha"], ["old_reactions", null]]
      .map(([name, space]) => [`${name}/${pyKey(space as string | null)}`, layers(SETTINGS[name as string], space as string | null)]))).toEqual(vendor.layers);
    expect(Object.fromEntries(Object.keys(SETTINGS).map((name) => [name, resolveSettings(layers(SETTINGS[name], "alpha"))]))).toEqual(vendor.resolve);
    expect({
      pick: pickWords({ agent: "codex", model: "gpt-5", effort: "high" }, "unset"),
      argv: pickWords({ argv: ["/usr/local/bin/codex", "--no-daemon"] }, "unset"),
      none: pickWords(null, "unset"),
      empty: pickWords({}, "unset"),
    }).toEqual(vendor.pick_words);
  });

  test("the block's lines, the block, its digest and a notice are the vendored command's", () => {
    expect(Object.fromEntries(CASES.map(([name, space, auto]) => [`${name}/${pyKey(space)}/${auto}`, rowsOf(name, space, auto)]))).toEqual(vendor.rows);
    expect(Object.fromEntries([["empty", null, "off"], ["space", "alpha", "on"], ["notes_both", null, "off"]]
      .map(([name, space, auto]) => [`${name}/${pyKey(space as string | null)}/${auto}`, block(rowsOf(name as string, space as string | null, auto as string))]))).toEqual(vendor.block);
    expect(Object.fromEntries([["empty", null, "off"], ["space", "alpha", "on"]]
      .map(([name, space, auto]) => [`${name}/${pyKey(space as string | null)}/${auto}`, digest(rowsOf(name as string, space as string | null, auto as string))]))).toEqual(vendor.digest);
    expect({
      none: parseLabel(null), empty: parseLabel(""), some: parseLabel("agent:abc123,base:def456"), broken: parseLabel("agent"),
    }).toEqual(vendor.parse);
    const changed = (keys: string[]) => rowsOf("space", "alpha", "on").filter((row) => keys.includes(row.key));
    expect({
      one: notice(changed(["base"])), two: notice(changed(["worktrees", "reactions"])),
      autopilot: notice(changed(["autopilot"])), feedback: notice(changed(["feedback"])),
    }).toEqual(vendor.notice);
  });
});

describe.skipIf(!vendorPresent)("schedules, Autopilot and Reactions", () => {
  test("a rule from plain words, and what sets a thing off, are the vendored command's", () => {
    const texts = ["hourly", "every hour", "every 30 minutes", "every 2 hours on weekdays from 8:00 to 18:00",
      "weekdays 9:00", "daily 9:00,17:30", "mon,thu 8:15", "at 9:00", "every 5 minutes"];
    expect(Object.fromEntries(texts.map((text) => [text, parseEvery(text, NOW)]))).toEqual(vendor.schedule.parse_every);
    expect(Object.fromEntries(["", "daily", "weekdays", "weekends", "mon,thu", "every mon and fri"].map((text) => [text, parseDays(text)])))
      .toEqual(vendor.schedule.parse_days);
    expect(Object.fromEntries(["9:00", "18.30", "09:05"].map((text) => [text, parseHhmm(text)]))).toEqual(vendor.schedule.parse_hhmm);
    const daySets = [[0, 1, 2, 3, 4, 5, 6], [0, 1, 2, 3, 4], [5, 6], [0, 3]];
    expect(Object.fromEntries(daySets.map((days) => [pyList(days), daysWords(days)]))).toEqual(vendor.schedule.days_words);
    expect({
      at: triggerWords({ every: parseEvery("weekdays 9:00,17:30", NOW) }),
      interval: triggerWords({ every: parseEvery("every 2 hours on weekdays from 8:00 to 18:00", NOW) }),
      hour: triggerWords({ every: parseEvery("hourly", NOW) }),
      minutes: triggerWords({ every: parseEvery("every 30 minutes", NOW) }),
      events: triggerWords({ on: ["ready", "stalled"] }),
      both: triggerWords({ every: parseEvery("daily 9:00", NOW), on: ["ready"] }),
      none: triggerWords({}),
    }).toEqual(vendor.schedule.trigger_words);
    // A one-off rule takes the same words as a task's --at.
    expect(parseEvery("once 2026-11-05 9:00", NOW)).toEqual({ text: "once 2026-11-05 9:00", kind: "once", at: "2026-11-05 09:00" });
  });

  test("what applies of Autopilot, and the Reactions words, are the vendored command's", () => {
    const eff = resolve({ d: STATE, a: STATE.spaces.alpha, space: "alpha", cfg: SETTINGS.space, now: NOW });
    expect(eff).toEqual(vendor.autopilot.resolve_space);
    expect(resolve({ d: STATE, a: null, space: null, cfg: SETTINGS.empty, now: NOW })).toEqual(vendor.autopilot.resolve_everywhere);
    expect(triggerOf(eff)).toBe(vendor.autopilot.trigger_of);
    expect({ alpha: directionOf("alpha", SETTINGS.space), none: directionOf(null, SETTINGS.empty) }).toEqual(vendor.autopilot.direction_of);
    expect({ space: autopilotLayers(SETTINGS.space, "alpha"), empty: autopilotLayers(SETTINGS.empty, null) }).toEqual(vendor.autopilot.layers);
    expect({
      on: Object.fromEntries([["empty", null], ["everywhere", "alpha"], ["space", "alpha"], ["old_reactions", null]]
        .map(([name, space]) => [String(space), reactionsOn(space as string | null, SETTINGS[name as string])])),
      scope: Object.fromEntries([["empty", null], ["everywhere", "alpha"], ["space", "alpha"], ["old_reactions", null]]
        .map(([name, space]) => [String(space), scopeOf(space as string | null, SETTINGS[name as string])])),
      feedback_on: { null: feedbackOn(null, SETTINGS.empty), alpha: feedbackOn("alpha", SETTINGS.space) },
      feedback_repo: Object.fromEntries(Object.keys(SETTINGS).map((name) => [name, feedbackRepo(SETTINGS[name])])),
      repo_of: Object.fromEntries(["iodone/collie", "https://github.com/iodone/collie.git", "www.github.com/a/b/", "nope", null].map((value) => [String(value), repoOf(value)])),
      told: { on: told(true), off: told(false), on_space: told(true, "space") },
      agent_note_words: { on: GUIDE, off: OFF },
    }).toEqual(vendor.reactions);
  });
});

describe.skipIf(!vendorPresent)("the settings and reactions passes", () => {
  const sandbox = () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-settings-"));
    mkdirSync(join(dir, "tasks"), { recursive: true });
    return { root: storeRoot(join(dir, "tasks")), dir };
  };
  const assistant = (over: Json = {}): Json => ({
    address: "c1", state: "live", turn: 7, template: "coordinator", status: { state: "idle" },
    foreground: { name: "claude" }, labels: { "herdr.space": "alpha", "herdr.role": "coordinator" }, ...over,
  });
  const worker = (over: Json = {}): Json => ({
    address: "t1", state: "live", turn: 3, status: { state: "idle" }, foreground: { name: "claude" },
    labels: { "herdr.task": "fold#1", "herdr.task.space": "alpha" }, ...over,
  });

  test("a new session is told its settings block and the Reactions guide, or just the Reactions words", async () => {
    const { root, dir } = sandbox();
    try {
      const calls: string[][] = [];
      const labels: string[] = [];
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "get") return JSON.stringify(args[1] === "c1" ? assistant() : worker());
        if (args[0] === "label") { labels.push(`${args[1]} ${args[2]}`); return ""; }
        return "";
      };
      const d = { everywhere: { agents: { reactions: true, feedback: true } } };
      const text = await sessionNote({ terminal: "c1", root, d, now: NOW, run });
      const rs = rows({ space: "alpha", d, auto: [false, "Every hour", ""] });
      expect(text).toBe(`${block(rs)}\n${GUIDE}`);
      expect(labels).toEqual([`c1 ${LABEL}=${digest(rs)}`, "c1 herdr.reactions=on"]);
      // A task worker gets the Reactions words and the feedback note, never the settings block.
      const workerText = await sessionNote({ terminal: "t1", root, d, now: NOW, run });
      expect(workerText.startsWith(GUIDE)).toBe(true);
      expect(workerText).toContain("collie feedback");
      expect(workerText).not.toContain("Your settings:");
      // Outside Herdr there is nothing to say.
      expect(await sessionNote({ terminal: "", root, d, now: NOW, run })).toBe("");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a running Assistant is told once what changed for its space, and never for a save that changed nothing", async () => {
    const { root, dir } = sandbox();
    try {
      const calls: string[][] = [];
      const d = { everywhere: { tasks: { base: "main" }, agents: { reactions: true } } };
      const rs = rows({ space: "alpha", d, auto: [false, "Every hour", ""] });
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.role=coordinator") ? [assistant()] : [] });
        if (args[0] === "get") return JSON.stringify(assistant({ labels: { ...assistant().labels, [LABEL]: digest(rs) } }));
        return "";
      };
      const options = { report: {} as Json, quiet: {} as Json, now: NOW, run, home: dir, root, d, screen: async () => "" };
      // Nothing changed: nothing is said, and the look is remembered.
      expect(await settingsPass(options)).toBeUndefined();
      expect(options.report.settings).toBeUndefined();
      expect(calls.some((call) => call[0] === "send")).toBe(false);
      // A save that changes a line for its space: one message, and the label says what it was told.
      const changed = { everywhere: { tasks: { base: "release" }, agents: { reactions: true } } };
      const after = rows({ space: "alpha", d: changed, auto: [false, "Every hour", ""] });
      const second = { ...options, d: changed, now: NOW + 120_000, report: {} as Json };
      const sent: string[][] = [];
      const run2: RuntimeRunner = async (_file, args) => {
        sent.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.role=coordinator") ? [assistant()] : [] });
        if (args[0] === "get") return JSON.stringify(assistant({ labels: { ...assistant().labels, [LABEL]: digest(rs) } }));
        return "";
      };
      await settingsPass({ ...second, run: run2 });
      expect(second.report.settings).toEqual([{ to: "c1", changed: ["base"] }]);
      const message = sent.find((call) => call[0] === "send")![2];
      expect(message).toContain('<herdr-setting name="base" value="release" scope="everywhere">');
      expect(message).toContain("Base branch is now release (new tasks branch from it)");
      expect(sent.some((call) => call[0] === "label" && call[2] === `${LABEL}=${digest(after)}`)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a running agent its hook taught is told once when Reactions change for its space", async () => {
    const { root, dir } = sandbox();
    try {
      const sent: string[][] = [];
      const d = { everywhere: { agents: { reactions: true } } };
      const run: RuntimeRunner = async (_file, args) => {
        sent.push(args);
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.reactions=off") ? [worker()] : [] });
        if (args[0] === "get") return JSON.stringify(worker({ labels: { ...worker().labels, "herdr.reactions": "off" } }));
        return "";
      };
      const report: Json = {};
      await reactionsPass({ report, quiet: {}, now: NOW, run, home: dir, root, d, screen: async () => "" });
      expect(report.reactions).toEqual([{ to: "t1", now: "on" }]);
      expect(sent.find((call) => call[0] === "send")![2]).toBe(told(true, "everywhere"));
      expect(sent.some((call) => call[0] === "label" && call[2] === "herdr.reactions=on")).toBe(true);
      // The look is remembered: the next pass within the minute says nothing.
      const again: Json = {};
      await reactionsPass({ report: again, quiet: {}, now: NOW + 1000, run, home: dir, root, d, screen: async () => "" });
      expect(again.reactions).toBeUndefined();
      expect(JSON.parse(readFileSync(join(root.dir, ".reactions.json"), "utf8")).at).toBe(NOW);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
