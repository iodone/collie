// `collie autopilot list | on | off | set | run-now`: what a space's Autopilot is, its switch, a
// wake now, and the fields it sets itself. The kernel's words are checked against the vendored
// command in test/autopilot.test.ts; this drives the commands over a fixed state and settings file.

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSettings } from "../plugins/state/files.ts";
import { readState } from "../plugins/autopilot/state.ts";
import { storeRoot, type Json } from "../plugins/task/store.ts";
import { listCommand, readCommand, switchCommand } from "../service/flows/autopilot.ts";
import { vendorPresent } from "./vendor.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

const NOW = 1_700_000_000_000;
const dirs: string[] = [];
const settingsBefore = process.env.COLLIE_TASK_SETTINGS;
const terminalBefore = process.env.HC_TERMINAL_ID;

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (settingsBefore === undefined) delete process.env.COLLIE_TASK_SETTINGS; else process.env.COLLIE_TASK_SETTINGS = settingsBefore;
  if (terminalBefore === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = terminalBefore;
});

/** A store, a settings file and a window that lists one space; `window: false` has no window. */
function sandbox(options: { window?: boolean; labels?: Record<string, string>; settings?: Json } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "collie-autopilot-cmd-"));
  dirs.push(dir);
  const root = storeRoot(join(dir, "tasks"));
  mkdirSync(root.dir, { recursive: true });
  const settings = join(dir, "settings.json");
  process.env.COLLIE_TASK_SETTINGS = settings;
  if (options.settings) Bun.write(settings, JSON.stringify(options.settings, null, 2));
  delete process.env.HC_TERMINAL_ID;
  if (options.labels) process.env.HC_TERMINAL_ID = "t1";
  const run: RuntimeRunner = async (file, args) => {
    if (file === "herdr-app" && args[0] === "ls") {
      if (options.window === false) throw new Error("no window here");
      return JSON.stringify({ spaces: [{ id: "sp1", name: "Collie", folder: join(dir, "folder") }] });
    }
    if (file === "hc" && args[0] === "get") return JSON.stringify({ address: args[1], state: "live", labels: options.labels ?? {} });
    return "{}";
  };
  return { dir, root, settings, run, home: dir, cfg: readSettings(settings), now: NOW };
}

const options = (box: ReturnType<typeof sandbox>, args: string[]) => ({ ...box, args });

describe("collie autopilot", () => {
  test("list says Everywhere's schedule and each space's Autopilot", async () => {
    const box = sandbox();
    const listed = await listCommand(options(box, []));
    expect(listed.view.everywhere).toMatchObject({ everywhere: true, space: null });
    expect(listed.text.split("\n")[0]).toContain("Everywhere:");
    // The window lists sp1 and it has no record yet: it is there, off.
    expect((listed.view.spaces as Json[]).map((space) => [space.space, space.on])).toEqual([["sp1", false]]);
    expect(listed.text).toContain("Collie: Autopilot off");
  });

  test("on switches a space on, names it from the window, and queues its first wake", async () => {
    const box = sandbox();
    const on = await switchCommand({ ...options(box, ["--space", "sp1"]), sub: "on" });
    expect(on.text).toContain("Autopilot is on:");
    const record = (readState(box.root).spaces as Record<string, Json>).sp1;
    expect([record.on, record.name, record.folder]).toEqual([true, "Collie", join(box.dir, "folder")]);
    // Its first wake goes now, queued until its Assistant is idle: with no Assistant here it waits.
    expect(record.pending).toBeTruthy();
    expect(on.text).toContain("First wake queued:");
    // Everywhere's heartbeat file is written with its starter.
    expect(existsSync(join(box.home, ".config", "herdr-core", "autopilot", "everywhere.md"))).toBe(true);
    // Switching it on again is not a second first wake.
    const again = await switchCommand({ ...options(box, ["--space", "sp1"]), sub: "on" });
    expect(again.text).not.toContain("First wake queued:");
  });

  test("off switches it off; run-now needs it on", async () => {
    const box = sandbox();
    await expect(switchCommand({ ...options(box, ["--space", "sp1"]), sub: "run-now" }))
      .rejects.toThrow("Autopilot is off in this space: turn it on first.");
    await switchCommand({ ...options(box, ["--space", "sp1"]), sub: "on" });
    const off = await switchCommand({ ...options(box, ["--space", "sp1"]), sub: "off" });
    expect(off.text).toBe("Autopilot is off.");
    expect((readState(box.root).spaces as Record<string, Json>).sp1.on).toBe(false);
  });

  test("a space is the caller's own when it names none, and the switch is per space", async () => {
    const box = sandbox({ labels: { "herdr.space": "sp1" } });
    const on = await switchCommand({ ...options(box, []), sub: "on" });
    expect(on.text).toContain("Autopilot is on:");
    expect((readState(box.root).spaces as Record<string, Json>).sp1.on).toBe(true);
    await expect(switchCommand({ ...options(box, ["--everywhere"]), sub: "on" })).rejects.toThrow("pass --space");
    await expect(switchCommand({ ...options(box, ["--everywhere"]), sub: "run-now" }))
      .rejects.toThrow("Run now wakes one space's Assistant: pass --space.");
  });

  test("set writes what a space sets itself, and default follows Everywhere again", async () => {
    const box = sandbox();
    const set = await switchCommand({ ...options(box, ["--space", "sp1", "--every", "every 30 minutes", "--on", "ready,failed"]), sub: "set" });
    expect(set.text).toContain("Autopilot wakes this space:");
    const written = readSettings(box.settings);
    expect(written.spaces.sp1.autopilot).toEqual({ every: "every 30 minutes", events: ["ready", "failed"] });
    // "default" unsets it there, so the space follows Everywhere's again.
    await switchCommand({ ...options(box, ["--space", "sp1", "--every", "default", "--on", "default"]), sub: "set" });
    expect(readSettings(box.settings).spaces?.sp1?.autopilot).toBeUndefined();
    // Everywhere's own is the other level.
    await switchCommand({ ...options(box, ["--everywhere", "--every", "every 2 hours"]), sub: "set" });
    expect(readSettings(box.settings).everywhere.autopilot).toEqual({ every: "every 2 hours" });
    // Nothing to set says so.
    await expect(switchCommand({ ...options(box, ["--space", "sp1"]), sub: "set" })).rejects.toThrow("Give --every, --on, --heartbeat or --direction");
  });

  test("a copy of settings pushed from the machine whose window sets them is refused", async () => {
    const box = sandbox({ settings: { pushed_from: "vm", version: 1 } });
    await expect(switchCommand({ ...options(box, ["--space", "sp1", "--every", "every 30 minutes"]), sub: "set" }))
      .rejects.toThrow("change Autopilot in Settings there");
  });

  test("show and heartbeat read a space's Autopilot without writing", async () => {
    const box = sandbox();
    await switchCommand({ ...options(box, ["--space", "sp1"]), sub: "on" });
    const shown = await readCommand({ ...options(box, ["--space", "sp1"]), sub: "show" });
    expect([shown.view.space, shown.view.on]).toEqual(["sp1", true]);
    expect(shown.text).toContain("Collie: Autopilot on");
    // heartbeat is Everywhere's own when no space is named, and it makes the file when it is missing.
    const beat = await readCommand({ ...options(box, []), sub: "heartbeat" });
    expect(beat.view.everywhere).toBe(true);
    expect(existsSync(join(box.home, ".config", "herdr-core", "autopilot", "everywhere.md"))).toBe(true);
  });

  test("list asks the other machines the window lists", async () => {
    const box = sandbox();
    const asked: string[][] = [];
    const run: RuntimeRunner = async (file, args) => {
      if (file === "hc" && args[0] === "exec") {
        asked.push(args);
        return JSON.stringify({ everywhere: { trigger: "Off" }, spaces: [{ space: "sp1", on: true, own: [], trigger: "Every 30 minutes" }] });
      }
      if (file === "herdr-app" && args[0] === "ls") {
        return JSON.stringify({ spaces: [{ id: "sp1", name: "Collie", folder: join(box.dir, "folder") }, { id: "vm/sp1", machine: "vm", name: "Demo" }] });
      }
      return "{}";
    };
    const listed = await listCommand({ ...box, run, args: [] });
    expect(asked).toEqual([["exec", "--on", "vm", "--", "collie", "autopilot", "list", "--here", "--json"]]);
    const far = (listed.view.spaces as Json[]).find((space) => space.machine === "vm");
    expect([far?.space, far?.on, far?.name]).toEqual(["vm/sp1", true, "Demo"]);
    // --here asks nobody.
    asked.length = 0;
    await listCommand({ ...box, run, args: ["--here"] });
    expect(asked).toEqual([]);
  });
});

/** Every string in a value, with this sandbox's paths named by their place. */
function scrub(value: unknown, home: string, folder: string): unknown {
  if (typeof value === "string") return value.split(home).join("$HOME").split(folder).join("$FOLDER");
  if (Array.isArray(value)) return value.map((item) => scrub(item, home, folder));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => [key, scrub(item, home, folder)]));
  }
  return value;
}

describe("the vendored command's own answers", () => {
  test.skipIf(!vendorPresent)("list, on, off and set say and write what it says and writes", async () => {
    const vendor = JSON.parse(spawnSync("python3", [new URL("./vendor-autopilot-commands.py", import.meta.url).pathname], {
      cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    }).stdout);
    const box = sandbox();
    const steps = [];
    for (const step of vendor.steps as { argv: string[] }[]) {
      const [sub, ...args] = step.argv;
      const result = sub === "list" ? await listCommand({ ...box, args })
        : sub === "show" || sub === "heartbeat" ? await readCommand({ ...box, args, sub })
          : await switchCommand({ ...box, args, sub: sub as "on" | "off" | "set" | "run-now" });
      const record = ((readState(box.root).spaces ?? {}) as Record<string, Json>).sp1 ?? {};
      // The probe says "no settings file" as {}; a file that is there says what each level holds.
      const file = existsSync(box.settings) ? readSettings(box.settings) : null;
      steps.push({
        argv: step.argv,
        view: result.view,
        text: result.text,
        record: Object.fromEntries(["on", "name", "folder", "next_run", "pending", "applied"].map((key) => [key, record[key] ?? null])),
        settings: file === null ? {} : { everywhere: file.everywhere?.autopilot ?? null, sp1: file.spaces?.sp1?.autopilot ?? null },
      });
    }
    expect(scrub(steps, box.home, join(box.dir, "folder"))).toEqual(scrub(vendor.steps, vendor.home, vendor.folder));
  }, 30_000);
});
