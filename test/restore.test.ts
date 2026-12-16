import { describe, expect, test } from "bun:test";
import { readPassState, writePassState } from "../plugins/state/pass-state.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restorePlan, restoreSpaces } from "../plugins/backups/state.ts";
import { machinesPass } from "../plugins/machines/pass.ts";
import { storeRoot } from "../plugins/task/store.ts";
import { scratchRoot, seedList } from "./support/store.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";
import type { Sh } from "../plugins/machines/reach.ts";

// What a backup would recreate: the ported reader is compared with the answers recorded
// for a fixed backup folder, which it also wrote (test/goldens/restore, captured once); then the
// machines round's reach refresh.
const folder = join(import.meta.dir, "goldens", "restore", "backup");
const recorded = JSON.parse(readFileSync(join(import.meta.dir, "goldens", "restore", "answers.json"), "utf8").replaceAll("{FOLDER}", folder));

describe("what a backup would recreate", () => {
  test("the plan and the words are the recorded ones", () => {
    expect(restorePlan(folder)).toEqual(recorded.plan);
    const { plan, text } = restoreSpaces({ appHome: "/nonexistent", backup: folder });
    expect(plan).toEqual(recorded.plan);
    expect(text).toBe(recorded.text);
    // A dry run: it says so, and names what each pane was and what it would run again.
    expect(text.startsWith("Backup ")).toBe(true);
    expect(text).toContain("Dry run: nothing is changed.");
    expect(text).toContain("t1: claude in /home/me");
    expect(text).toContain("t2: terminal (not live when saved)");
    expect(text).toContain("vm-c: not saved (timed out)");
  });

  test("Collie's own state in a backup is not a machine's document", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-restore-state-"));
    try {
      const backup = join(dir, "2023-11-14T22-13-20Z");
      mkdirSync(backup, { recursive: true });
      writeFileSync(join(backup, "this-computer.json"), JSON.stringify({ machine: null, doc: { value: {} }, terminals: [] }));
      writeFileSync(join(backup, "sidebar.json"), JSON.stringify({}));
      // What a round saves of the database: restored with `collie state import`, never as a Space.
      writeFileSync(join(backup, "collie-state.json"), JSON.stringify({ machine: null, tables: { facts: [] } }));
      expect(restorePlan(backup).machines).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("no backup named lists them, and one that isn't there is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-restore-list-"));
    try {
      const appHome = join(dir, "herdr-app");
      mkdirSync(join(appHome, "data", "backups", "2023-11-14T22-13-20Z"), { recursive: true });
      mkdirSync(join(appHome, "data", "backups", "2023-11-15T22-13-20Z"), { recursive: true });
      const listed = restoreSpaces({ appHome });
      expect(listed.plan).toEqual({ backups: ["2023-11-14T22-13-20Z", "2023-11-15T22-13-20Z"] });
      expect(listed.text).toContain("restore-spaces <backup> (or latest)");
      expect(restoreSpaces({ appHome, backup: "latest" }).plan.backup).toBe("2023-11-15T22-13-20Z");
      expect(() => restoreSpaces({ appHome, backup: "nope" })).toThrow("No backup nope");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the machines round", () => {
  test("the reach map is refreshed in the background when it is old, and never twice at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-machines-"));
    try {
      const root = scratchRoot(dir);
      mkdirSync(root.dir, { recursive: true });
      const run: RuntimeRunner = async (_file, args) => {
        if (args[0] === "server") return JSON.stringify({ core: { id: "c1", name: "here" } });
        if (args[0] === "machine") return JSON.stringify({ machines: [] });
        if (args[0] === "ls") return JSON.stringify({ terminals: [] });
        return "{}";
      };
      // A check that takes a moment, so its lock is certainly held while the next round comes.
      const sh: Sh = async () => { await Bun.sleep(200); return { code: 255, out: "", err: "no tailscale" }; };
      const now = 1_700_000_000_000;
      const options = { root, now, run, home: dir, sh };
      // No map yet: a check starts in the background, and a second round doesn't start another.
      expect(machinesPass(options)).toBe(true);
      expect(machinesPass(options)).toBe(false);
      await Bun.sleep(400);
      expect(Object.keys(readPassState(root.db, "reach")).length).toBeGreaterThan(0);
      const map = readPassState(root.db, "reach");
      expect(map.at).toBe(now);
      expect(map.graph).toMatchObject({ core: { id: "c1", name: "here" }, links: [] });
      // A fresh map: nothing to do. Five minutes later it is refreshed again.
      expect(machinesPass({ ...options, now: now + 60_000 })).toBe(false);
      expect(machinesPass({ ...options, now: now + 5 * 60_000 })).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
