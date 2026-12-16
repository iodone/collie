// `collie task <verb> --help` answers from protocol/task-help.json, so no machine needs an
// interpreter to read what a verb takes. The file describes the verbs the service answers; this
// checks its shape and that it names exactly the commands protocol/task-commands.json allows.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const FILE = join(REPO, "protocol", "task-help.json");
const COMMANDS = join(REPO, "protocol", "task-commands.json");

type Help = { usage: string; choices: string; help: Record<string, string> };

const stored = (): Help => JSON.parse(readFileSync(FILE, "utf8"));

describe("task help", () => {
  test("the help names exactly the commands the service answers", () => {
    const help = stored();
    const commands: string[] = JSON.parse(readFileSync(COMMANDS, "utf8"));
    expect(help.usage).toContain("usage: collie task [-h]");
    expect(help.help[""]).toContain("usage: collie task [-h]");
    // One entry per command, and nothing for a command the service refuses.
    expect(Object.keys(help.help).sort()).toEqual([...commands, ""].sort());
    expect(help.choices.split(",").map((word) => word.trim()).sort()).toEqual([...commands].sort());
    for (const verb of commands) {
      expect(help.help[verb]).toContain(`usage: collie task ${verb}`);
    }
  });
});
