import { describe, expect, test } from "bun:test";
import { vendorPresent } from "./vendor.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restorePlan, restoreSpaces } from "../plugins/backups/state.ts";
import { machinesPass } from "../plugins/machines/pass.ts";
import { storeRoot } from "../plugins/task/store.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";
import type { Sh } from "../plugins/machines/reach.ts";

// What a backup would recreate: this test runs the vendored command on a fixed backup folder
// (test/vendor-restore.py, which also writes it) and compares the ported reader with it; then the
// machines round's reach refresh.
// The vendored command's answer for fixed inputs, where it can be run: without it these
// comparisons are skipped (npm run test:baseline runs them).
const vendor = vendorPresent ? JSON.parse(spawnSync("python3", [new URL("./vendor-restore.py", import.meta.url).pathname], {
  cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}).stdout) : {};

describe.skipIf(!vendorPresent)("what a backup would recreate", () => {
  test("the plan and the words are the vendored command's", () => {
    expect(restorePlan(vendor.folder)).toEqual(vendor.plan);
    const { plan, text } = restoreSpaces({ appHome: "/nonexistent", backup: vendor.folder });
    expect(plan).toEqual(vendor.plan);
    expect(text).toBe(vendor.text);
    // A dry run: it says so, and names what each pane was and what it would run again.
    expect(text.startsWith("Backup ")).toBe(true);
    expect(text).toContain("Dry run: nothing is changed.");
    expect(text).toContain("t1: claude in /home/me");
    expect(text).toContain("t2: terminal (not live when saved)");
    expect(text).toContain("vm-c: not saved (timed out)");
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

describe.skipIf(!vendorPresent)("the machines round", () => {
  test("the reach map is refreshed in the background when it is old, and never twice at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-machines-"));
    try {
      const root = storeRoot(join(dir, "tasks"));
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
      expect(existsSync(join(root.dir, ".reach.json"))).toBe(true);
      const map = JSON.parse(readFileSync(join(root.dir, ".reach.json"), "utf8"));
      expect(map.at).toBe(now);
      expect(map.graph).toMatchObject({ core: { id: "c1", name: "here" }, links: [] });
      // A fresh map: nothing to do. Five minutes later it is refreshed again.
      expect(machinesPass({ ...options, now: now + 60_000 })).toBe(false);
      expect(machinesPass({ ...options, now: now + 5 * 60_000 })).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
