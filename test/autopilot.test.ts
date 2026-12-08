import { describe, expect, test } from "bun:test";
import { vendorPresent } from "./vendor.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blank, current, everywhereView, heartbeatOf, lineOf, logWake, queue, shownName, syncState, view, when } from "../kernel/autopilot.ts";
import { OLD_STARTERS, STARTER } from "../kernel/autopilot-text.ts";
import { storeRoot, type Json } from "../plugins/task/store.ts";
import { autopilotPass, checkCommand, completeCommand, progressCommand } from "../service/flows/autopilot.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

// Autopilot's record, view and line: this test runs the vendored command on fixed state
// (test/vendor-autopilot.py) and compares the ported kernel with it, then drives the pass.
// The vendored command's answer for fixed inputs, where it can be run: without it these
// comparisons are skipped (npm run test:baseline runs them).
const vendor = vendorPresent ? JSON.parse(spawnSync("python3", [new URL("./vendor-autopilot.py", import.meta.url).pathname], {
  cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}).stdout) : {};
const NOW = vendor.now as number;
const HOME = (vendor.home ?? "") as string;

const CFG: Json = {
  everywhere: { autopilot: { every: "weekdays 9:00", direction: "Ship the thing" } },
  spaces: { alpha: { autopilot: { every: "daily 8:00", events: ["ready"] } } },
};
const STATE: Json = {
  version: 2, everywhere: {},
  spaces: {
    alpha: { on: true, name: "Shop", folder: "/srv/shop", next_run: NOW + 3_600_000, applied: { on: true, every: "weekdays 9:00", events: [] },
      pending: { reasons: ["schedule"], at: NOW - 1000 },
      last_wake: { at: NOW - 60_000, reason: "schedule", outcome: "Delivered" },
      wakes: [{ at: NOW - 60_000, reason: "schedule", outcome: "Delivered" }] },
    beta: { on: false, folder: "/home/me" },
    gamma: { on: true, folder: "/root" },
  },
};
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const FILE = "Push it forward.\n";
const HEARTBEAT = join(HOME, "everywhere.md");

describe.skipIf(!vendorPresent)("a space's Autopilot record", () => {
  test("its times, heartbeat, queue and wake log are the vendored command's", () => {
    expect({ "0": when(0), [String(NOW)]: when(NOW), [String(NOW + 3_600_000)]: when(NOW + 3_600_000) }).toEqual(vendor.when);
    expect({ starter: current(STARTER), old: current(OLD_STARTERS[0]), own: current("My own words") }).toEqual(vendor.current);
    expect({ starter: blank(STARTER), empty: blank("   "), own: blank("words") }).toEqual(vendor.blank);
    expect({
      alpha: heartbeatOf({ cfg: CFG, space: "alpha", fileWords: FILE }),
      beta: heartbeatOf({ cfg: CFG, space: "beta", fileWords: FILE }),
      own: heartbeatOf({ cfg: { spaces: { alpha: { autopilot: { heartbeat: "Mine" } } } }, space: "alpha", fileWords: FILE }),
    }).toEqual(vendor.heartbeat_of);
    const record = clone(STATE.spaces.alpha);
    queue(record, "event:ready HAT-4", NOW);
    queue(record, "schedule", NOW);
    queue(record, "event:ready HAT-4", NOW);
    expect(record.pending).toEqual(vendor.queue);
    const woken = clone(STATE.spaces.alpha);
    logWake(woken, "run now", "Delivered", NOW);
    expect({ last: woken.last_wake, wakes: woken.wakes }).toEqual(vendor.log_wake);
  });

  test("what changed in what applies, its view and its line are the vendored command's", () => {
    const steady = clone(STATE);
    syncState({ d: steady, cfg: CFG, now: NOW });
    const switched = clone(STATE);
    switched.spaces.alpha.applied = { on: false, every: "weekdays 9:00", events: [] };
    switched.spaces.alpha.on = true;
    syncState({ d: switched, cfg: CFG, now: NOW });
    const off = clone(STATE);
    off.spaces.alpha.applied = { on: true, every: "weekdays 9:00", events: [] };
    off.spaces.alpha.on = false;
    syncState({ d: off, cfg: CFG, now: NOW });
    expect({ steady: steady.spaces, switched_on: switched.spaces.alpha, turned_off: off.spaces.alpha }).toEqual(vendor.sync);
    const v = (space: string) => view({ d: STATE, space, record: STATE.spaces[space], cfg: CFG, fileWords: FILE, heartbeat: HEARTBEAT });
    expect({ alpha: v("alpha"), beta: v("beta"), gamma: v("gamma") }).toEqual(vendor.view);
    expect(everywhereView({ d: STATE, cfg: CFG, fileWords: FILE, heartbeat: HEARTBEAT })).toEqual(vendor.everywhere_view);
    expect({
      alpha: lineOf(v("alpha"), HOME), beta: lineOf(v("beta"), HOME), gamma: lineOf(v("gamma"), HOME),
      everywhere: lineOf(everywhereView({ d: STATE, cfg: CFG, fileWords: FILE, heartbeat: HEARTBEAT }), HOME),
      unreachable: lineOf({ name: "Shop", machine: "vm-b", unreachable: true }, HOME),
    }).toEqual(vendor.line_of);
    expect({
      named: shownName({ name: "Shop" }, HOME), tilde: shownName({ name: "~", folder: "/srv/shop" }, HOME),
      home: shownName({ folder: HOME }, HOME), root: shownName({ folder: "/root" }, HOME), machine: shownName({ name: "Shop", machine: "vm-b" }, HOME),
    }).toEqual(vendor.shown_name);
  });
});

describe.skipIf(!vendorPresent)("the autopilot pass", () => {
  const sandbox = () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-autopilot-"));
    mkdirSync(join(dir, "tasks"), { recursive: true });
    return { root: storeRoot(join(dir, "tasks")), dir, home: join(dir, "home") };
  };
  const coordinator = (turn: number): Json => ({
    address: "c1", state: "live", turn, template: "coordinator", status: { state: "idle" }, status_ms: NOW + 1,
    foreground: { name: "claude" }, labels: { "herdr.space": "alpha", "herdr.role": "coordinator" },
  });

  test("a due schedule wakes its idle Assistant, and the wake is settled when its turn ends", async () => {
    const { root, dir, home } = sandbox();
    try {
      mkdirSync(home, { recursive: true });
      const sent: string[][] = [];
      let turn = 1;
      const run: RuntimeRunner = async (_file, args) => {
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.role=coordinator") ? [coordinator(turn)] : [] });
        if (args[0] === "get") return JSON.stringify(args[1] === "c1" ? coordinator(turn) : { state: "dead" });
        sent.push(args);
        return "";
      };
      const cfg = { everywhere: { autopilot: { every: "every 30 minutes" } } };
      const options = { root, cfg, now: NOW, run, home, screen: async () => "" };
      // A first look only records: the pass has no schedule to fire until the record is applied.
      const state = { version: 2, everywhere: {}, spaces: { alpha: { on: true, name: "Shop", folder: "/srv/shop", next_run: NOW - 1000 } } };
      const { writeFileSync } = await import("node:fs");
      writeFileSync(join(root.dir, ".autopilot.json"), JSON.stringify(state));
      const report: Json = {};
      await autopilotPass({ ...options, report });
      expect(report.autopilot).toEqual([{ space: "alpha", to: "c1", why: "schedule" }]);
      const message = sent.find((call) => call[0] === "send")![2];
      expect(message.startsWith('<herdr-autopilot reason="schedule" space="alpha">')).toBe(true);
      expect(message).toContain("Autopilot wake: schedule, Tue 22:13.");
      expect(message).toContain("Heartbeat (");
      expect(message).toContain("Saved progress: none yet (this is the first wake).");
      const record = JSON.parse(readFileSync(join(root.dir, ".autopilot.json"), "utf8")).spaces.alpha;
      expect(record.pending).toBeUndefined();
      expect(record.inflight).toMatchObject({ to: "c1", reason: "schedule", turn: 1 });
      expect(record.last_wake).toMatchObject({ reason: "schedule", outcome: "Delivered" });
      expect(record.next_run).toBeGreaterThan(NOW);

      // Its turn ended: the wake is settled, and nothing is sent again.
      turn = 2;
      const second: Json = {};
      await autopilotPass({ ...options, now: NOW + 60_000, report: second });
      expect(second.autopilot).toBeUndefined();
      const settled = JSON.parse(readFileSync(join(root.dir, ".autopilot.json"), "utf8")).spaces.alpha;
      expect(settled.inflight).toBeUndefined();
      expect(settled.last_wake.outcome).toBe("Turn ended, no progress saved");

      // What the Assistant saves, and a goal met.
      const saved = await progressCommand({ ...options, now: NOW + 120_000, args: ["--space", "alpha", "Started HAT-4; next: check its review"] });
      expect(saved.text).toBe("Progress saved.");
      expect(saved.view.progress).toMatchObject({ text: "Started HAT-4; next: check its review" });
      const done = await completeCommand({ ...options, now: NOW + 180_000, args: ["--space", "alpha", "The goal is met: the release is out."] });
      expect(done.text).toContain("Goal complete: Autopilot is now off in this space.");
      const off = JSON.parse(readFileSync(join(root.dir, ".autopilot.json"), "utf8")).spaces.alpha;
      expect(off).toMatchObject({ on: false, next_run: null, completed: { text: "The goal is met: the release is out." } });
      expect(off.progress.text).toContain("Goal complete:");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a schedule is checked without saving, and refused when it isn't one", () => {
    expect(checkCommand({ args: ["every 30 minutes"], now: NOW }).text).toBe("Every 30 minutes");
    expect(checkCommand({ args: ["off"], now: NOW })).toEqual({ view: { every: null, trigger: "Off" }, text: "Off" });
    expect(checkCommand({ args: ["weekdays 9:00"], now: NOW }).view.every).toBe("weekdays 9:00");
    expect(() => checkCommand({ args: ["sometime"], now: NOW })).toThrow();
  });
});
