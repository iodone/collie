// `collie task <verb> --help` answers from protocol/task-help.json, so no machine needs python to
// read what a verb takes. The file is the vendored command's own help, captured while it was still
// the baseline, with the command named as the CLI has it now; this checks the shape the CLI reads.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const FILE = join(REPO, "protocol", "task-help.json");

type Help = { usage: string; choices: string; help: Record<string, string> };

const stored = (): Help => JSON.parse(readFileSync(FILE, "utf8"));

describe("task help", () => {
  test("the file names the vendored command's own usage", () => {
    const help = stored();
    expect(help.usage).toContain("usage: collie task [-h]");
    expect(help.choices).toContain("list");
    for (const verb of ["add", "list", "show", "start", "status", "ready", "accept", "done"]) {
      expect(help.help[verb]).toContain(`usage: collie task ${verb}`);
    }
    expect(help.help[""]).toContain("usage: collie task [-h]");
  });
});
