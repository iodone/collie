// A command means where it was typed. The service is a unit with no terminal, no Space and a
// directory of its own, so the CLI says where it is and the commands take "here" from there.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as commands from "../service/commands.ts";
import { openStateDb } from "../plugins/state/db.ts";
import { storeFiles } from "../plugins/task/store.ts";
import { scratchRoot } from "./support/store.ts";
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

/** A service's own world: no terminal of its own, a store, and an `hc` that knows one. */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "collie-caller-"));
  dirs.push(dir);
  const folder = join(dir, "folder");
  mkdirSync(folder, { recursive: true });
  const realFolder = realpathSync(folder);
  const settings = join(dir, "settings.json");
  writeFileSync(settings, JSON.stringify({}));
  process.env.COLLIE_TASK_SETTINGS = settings;
  delete process.env.HC_TERMINAL_ID;
  const root = scratchRoot(dir);
  const run: RuntimeRunner = async (file, args) => {
    if (file === "hc" && args[0] === "get") return JSON.stringify({ address: args[1], state: "live", cwd: realFolder, labels: { "herdr.space": "sp1" } });
    return "{}";
  };
  return { dir, folder: realFolder, root, ctx: { run, now: NOW, db: root.db, taskStore: { dir: root.dir } } };
}

describe("the caller's context", () => {
  test("autopilot progress is the space of the terminal it was typed in", async () => {
    const { ctx } = sandbox();
    // Without a caller the service cannot know: the words a person gets today.
    await expect(commands.autopilot(ctx, ["progress", "shipped the first half"], {})).rejects.toThrow("Which space?");
    // With one it is that terminal's own Space — the next words are about that Space's Autopilot.
    await expect(commands.autopilot(ctx, ["progress", "shipped the first half"], { me: "t1" })).rejects.toThrow("This space has no Autopilot");
  });

  test("auto add belongs to the directory it was typed in, not the service's", async () => {
    const { ctx, folder, root } = sandbox();
    await commands.auto(ctx, ["add", "Nightly", "--every", "hourly"], { cwd: folder });
    const lists = storeFiles(root).filter((data) => data.folder === folder);
    expect(lists).toHaveLength(1);
    expect((lists[0].automations ?? []).map((automation: { title: string }) => automation.title)).toEqual(["Nightly"]);
  });
});
