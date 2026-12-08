import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsFor, settingsLayers } from "../kernel/settings.ts";
import { readSettings } from "../plugins/state/files.ts";
import { vendorPresent } from "./vendor.ts";

// The vendored collie-task is the oracle for how the person's settings layer.
const REPO = new URL("../", import.meta.url).pathname;
const FOLDER = "/repo/collie";

function vendorSettings(file: string, space?: string): unknown {
  const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(REPO, "vendor/herdr-task"))})
from types import SimpleNamespace
from herdr_task.settings import settings_for
print(json.dumps(settings_for(SimpleNamespace(loc={"folder": ${JSON.stringify(FOLDER)}}), ${space ? JSON.stringify(space) : "None"})))
`;
  const run = spawnSync("python3", ["-c", script], { encoding: "utf8", env: { ...process.env, COLLIE_TASK_SETTINGS: file } });
  if (run.status !== 0) throw new Error(`vendored settings_for failed: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

const fixtures: { name: string; settings?: unknown; space?: string; broken?: boolean }[] = [
  { name: "no file" },
  { name: "an unreadable file", broken: true },
  { name: "nothing set", settings: {} },
  { name: "everywhere only", settings: { everywhere: { tasks: { max_running: 3, worktrees: false } } } },
  { name: "this machine over everywhere", settings: {
    everywhere: { tasks: { max_running: 3, base: "main" } },
    machines: { local: { tasks: { max_running: 5 } } }, here: "local",
  } },
  { name: "another machine's layer", settings: {
    machines: { vm: { tasks: { base: "vm-main" } } }, here: "vm",
  } },
  { name: "the space working in the folder", settings: {
    spaces: { sp1: { folder: FOLDER, tasks: { base: "space-main" } }, sp2: { folder: "/other", tasks: { base: "other" } } },
  } },
  { name: "a named space in the folder", settings: {
    spaces: { sp1: { folder: FOLDER, tasks: { base: "one" } }, sp2: { folder: FOLDER, tasks: { base: "two" } } },
  }, space: "sp2" },
  { name: "a named space that is not in the folder", settings: {
    spaces: { sp1: { folder: FOLDER, tasks: { base: "one" } }, sp2: { folder: "/other", tasks: { base: "two" } } },
  }, space: "sp2" },
  { name: "a space named as a label writes it", settings: {
    spaces: { sp1: { folder: FOLDER, tasks: { base: "one" } } },
  }, space: "vm/sp1" },
  { name: "a null unsets nothing", settings: { everywhere: { tasks: { max_running: null, base: "kept" } } } },
  { name: "an unknown task setting is dropped", settings: { everywhere: { tasks: { nope: 1, base: "x" } } } },
  { name: "a value where a block belongs", settings: { everywhere: { agents: "nope" } } },
  { name: "an unknown block is dropped", settings: { everywhere: { nope: { a: 1 }, driver: { model: "m" } } } },
];

describe.skipIf(!vendorPresent)("settings layering", () => {
  for (const fixture of fixtures) {
    test(fixture.name, () => {
      const dir = mkdtempSync(join(tmpdir(), "collie-settings-"));
      try {
        const file = join(dir, "settings.json");
        if (fixture.broken) writeFileSync(file, "{not json");
        else if (fixture.settings !== undefined) writeFileSync(file, JSON.stringify(fixture.settings));
        const ported = settingsFor(settingsLayers({ settings: readSettings(file), folder: FOLDER, space: fixture.space }));
        expect(ported).toEqual(vendorSettings(file, fixture.space));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
