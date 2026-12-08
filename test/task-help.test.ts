// `collie task <verb> --help` answers from protocol/task-help.json, so no machine needs python to
// read what a verb takes. The file is the vendored command's own help, captured: this test runs that
// command and compares every line, and TASK_HELP_UPDATE=1 rewrites the file from it.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const VENDOR = join(REPO, "vendor", "herdr-task");
const FILE = join(REPO, "protocol", "task-help.json");
const BOOTSTRAP = [
  "import sys; sys.dont_write_bytecode = True",
  `sys.path.insert(0, ${JSON.stringify(VENDOR)})`,
  "sys.argv = ['collie-task'] + sys.argv[1:]",
  "from herdr_task.cli import main",
  "try:",
  "    main()",
  "except SystemExit as exit:",
  "    sys.stderr.write('EXIT %s\\n' % exit.code)",
].join("\n");

type Help = { usage: string; choices: string; help: Record<string, string> };

const vendored = (args: string[]): { out: string; err: string; code: number } => {
  const child = Bun.spawnSync(["python3", "-c", BOOTSTRAP, ...args], { cwd: REPO });
  const err = child.stderr.toString();
  const exit = err.match(/^EXIT (\d+)$/m);
  return { out: child.stdout.toString(), err: err.replace(/^EXIT \d+\n/m, ""), code: exit ? Number(exit[1]) : child.exitCode };
};

const python = Bun.spawnSync(["python3", "-c", "pass"]).exitCode === 0;

/** What the vendored command says today, in the shape the file holds. */
function capture(): Help {
  const top = vendored(["--help"]);
  const group = top.out.match(/\{([^}]+)\}/)?.[1] ?? "";
  const verbs = group.split(",").map((verb) => verb.trim()).filter(Boolean);
  const help: Record<string, string> = { "": top.out };
  for (const verb of verbs) help[verb] = vendored([verb, "--help"]).out;
  const unknown = vendored(["collie-help-probe", "--help"]).err.split("\n");
  const errorAt = unknown.findIndex((line) => line.startsWith("collie-task: error:"));
  return {
    usage: unknown.slice(0, errorAt).join("\n"),
    choices: unknown[errorAt]?.match(/\(choose from (.*)\)$/)?.[1] ?? "",
    help,
  };
}

const stored = (): Help => JSON.parse(readFileSync(FILE, "utf8"));

if (process.env.TASK_HELP_UPDATE === "1") {
  writeFileSync(FILE, `${JSON.stringify(capture(), null, 2)}\n`);
  console.log(`wrote ${FILE}`);
}

describe("task help", () => {
  test("the file names the vendored command's own usage", () => {
    const help = stored();
    expect(help.usage).toContain("usage: collie-task [-h]");
    expect(help.choices).toContain("list");
    for (const verb of ["add", "list", "show", "start", "status", "ready", "accept", "done"]) {
      expect(help.help[verb]).toContain(`usage: collie-task ${verb}`);
    }
    expect(help.help[""]).toContain("usage: collie-task [-h]");
  });

  test.skipIf(!python)("every stored line is what the vendored command prints", () => {
    const now = capture();
    const help = stored();
    expect(Object.keys(now.help).sort()).toEqual(Object.keys(help.help).sort());
    for (const [verb, text] of Object.entries(now.help)) expect({ verb, text }).toEqual({ verb, text: help.help[verb] });
    expect(now.usage).toBe(help.usage);
    expect(now.choices).toBe(help.choices);
  }, 60_000);
});
