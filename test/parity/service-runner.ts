// The ported task layer, as a parity runner: the same sandbox, the same commands, no vendor.

import { spawnSync } from "node:child_process";
import { argValue } from "../../kernel/args.ts";
import { storeRoot } from "../../plugins/task/store.ts";
import { readSettings } from "../../plugins/state/files.ts";
import { artifactsDir } from "../../plugins/task/artifacts.ts";
import { listTasks } from "../../service/flows/task-list.ts";
import { showTask } from "../../service/flows/task-show.ts";
import { editFlagsFromArgv, editTask } from "../../service/flows/task-edit.ts";
import { addFlagsFromArgv, addTask } from "../../service/flows/task-add.ts";
import { statusTask } from "../../service/flows/task-status.ts";
import { readyTask } from "../../service/flows/task-ready.ts";
import { completeTask, releaseTask } from "../../service/flows/task-complete.ts";
import { startFlagsFromArgv, startTask } from "../../service/flows/task-start.ts";
import { machineOf } from "../../plugins/herdr/launch.ts";
import { machineHold } from "../../plugins/machine/sample.ts";
import { noWindow } from "../../plugins/herdr/tabs.ts";
import { rmTask } from "../../service/flows/task-rm.ts";
import { configTask } from "../../service/flows/task-config.ts";
import { switchFlagsFromArgv, switchTask } from "../../service/flows/task-switch.ts";
import type { StepRunner } from "./harness.ts";

const PYTHON = spawnSync("which", ["python3"], { encoding: "utf8" }).stdout?.trim() || "python3";
// The vendored command names sys.executable in an agent's hook; the harness scrubs both python
// paths to one placeholder, so the port has to name the same interpreter the digest was made with.
const PYTHON_REAL = spawnSync(PYTHON, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout?.trim() || PYTHON;
const VENDOR_ENTRY = new URL("../../vendor/herdr-task/herdr-task", import.meta.url).pathname;

export const serviceRun: StepRunner = async (argv, box) => {
  const [command, ...rest] = argv;
  const root = storeRoot(box.env.COLLIE_TASK_STORE);
  try {
    if (command === "list") {
      const result = await listTasks({
        root, folder: argValue(rest, "--folder"), all: rest.includes("--all"),
        slim: rest.includes("--slim"), archived: rest.includes("--archived"), run: box.runtime, window: noWindow,
      });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      return { status: 0, stdout: JSON.stringify(rest.includes("--all") ? result.groups : result.groups[0]) };
    }
    if (command === "show") {
      const result = await showTask({
        root, settings: readSettings(box.env.COLLIE_TASK_SETTINGS), folder: argValue(rest, "--folder"),
        ref: rest[0], evidence: rest.includes("--evidence"), run: box.runtime, window: noWindow,
      });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      return { status: 0, stdout: JSON.stringify(result.view) };
    }
    if (command === "edit") {
      const result = await editTask({
        root, settings: readSettings(box.env.COLLIE_TASK_SETTINGS), folder: argValue(rest, "--folder"), ref: rest[0],
        flags: editFlagsFromArgv(rest),
        run: box.runtime, window: noWindow,
      });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      return { status: 0, stdout: JSON.stringify(result.view) };
    }
    if (command === "add") {
      const result = await addTask({
        root, settings: readSettings(box.env.COLLIE_TASK_SETTINGS), folder: argValue(rest, "--folder"),
        title: rest[0], flags: addFlagsFromArgv(rest), run: box.runtime, window: noWindow,
      });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      // A scheduled start says when it starts, the way the command it ports does.
      return { status: 0, stdout: JSON.stringify({ ...result.view, ...(result.reason ? { reason: result.reason } : {}) }) };
    }
    if (command === "status") {
      const done = argValue(rest, "--done");
      const result = await statusTask({
        root, settings: readSettings(box.env.COLLIE_TASK_SETTINGS), folder: argValue(rest, "--folder"), ref: rest[0],
        flags: {
          text: typeof rest[1] === "string" && !rest[1].startsWith("--") ? rest[1] : "",
          ...(done === undefined ? {} : { done: Number(done) }),
          ...(argValue(rest, "--left") === undefined ? {} : { left: argValue(rest, "--left") }),
        },
        run: box.runtime, window: noWindow,
      });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      return { status: 0, stdout: JSON.stringify(result.view) };
    }
    if (command === "ready") {
      const result = await readyTask({
        root, settings: readSettings(box.env.COLLIE_TASK_SETTINGS), folder: argValue(rest, "--folder"), ref: rest[0],
        flags: {
          summary: argValue(rest, "--summary"), details: argValue(rest, "--details"),
          proof: argValue(rest, "--proof"), agentsMd: argValue(rest, "--agents-md"),
        },
        artifactsDir: artifactsDir(box.env.COLLIE_ARTIFACTS_HOME),
        run: box.runtime, window: noWindow,
      });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      return { status: 0, stdout: JSON.stringify(result.view) };
    }
    if (command === "start") {
      const settings = readSettings(box.env.COLLIE_TASK_SETTINGS);
      const result = await startTask({
        root, settings, folder: argValue(rest, "--folder"), ref: rest[0],
        flags: startFlagsFromArgv(rest), run: box.runtime, window: noWindow,
        templates: box.env.COLLIE_TASK_TEMPLATES,
        // The sandbox's own words: its PATH has no browser, and its shell is this machine's.
        machine: { ...machineOf(settings, box.env), entry: VENDOR_ENTRY, python: PYTHON_REAL },
        worktreesRoot: box.env.COLLIE_WORKTREES,
        // The same machine the vendored command samples: its hold file sits beside this sandbox's store.
        machineHold: () => machineHold({ settings, home: box.env.HOME ?? "", storeDir: box.env.COLLIE_TASK_STORE }),
      });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      return {
        status: 0,
        stdout: JSON.stringify({
          ...result.view, ...(result.reason ? { reason: result.reason } : {}),
          ...(result.started
            ? { terminal: result.started.terminal, space: result.started.space, parent: result.started.parent, resumed: result.started.resumed }
            : {}),
        }),
      };
    }
    if (command === "rm") {
      const result = await rmTask({ root, folder: argValue(rest, "--folder"), ref: rest[0], run: box.runtime });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      return { status: 0, stdout: JSON.stringify(result.view) };
    }
    if (command === "config") {
      const prefix = argValue(rest, "--prefix");
      const result = await configTask({
        root, settings: readSettings(box.env.COLLIE_TASK_SETTINGS), folder: argValue(rest, "--folder"),
        ...(prefix === undefined ? {} : { prefix }), run: box.runtime, window: noWindow,
      });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      return { status: 0, stdout: JSON.stringify(result.view) };
    }
    if (command === "switch") {
      const settings = readSettings(box.env.COLLIE_TASK_SETTINGS);
      const result = await switchTask({
        root, settings, folder: argValue(rest, "--folder"), ref: rest[0], run: box.runtime,
        machine: { ...machineOf(settings, box.env), entry: VENDOR_ENTRY, python: PYTHON_REAL },
        templates: box.env.COLLIE_TASK_TEMPLATES, worktreesRoot: box.env.COLLIE_WORKTREES,
        home: box.env.HOME ?? "", ...switchFlagsFromArgv(rest),
      });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      return {
        status: 0,
        stdout: JSON.stringify({
          ...result.view, terminal: result.started.terminal, space: result.started.space,
          parent: result.started.parent, resumed: result.started.resumed, ended: result.ended,
        }),
      };
    }
    if (command === "release") {
      return { status: 0, stdout: JSON.stringify(await releaseTask({ root, folder: argValue(rest, "--folder"), ref: rest[0], run: box.runtime })) };
    }
    if (command === "accept" || command === "done") {
      const result = await completeTask({
        root, folder: argValue(rest, "--folder"), ref: rest[0], kind: command,
        doneBy: argValue(rest, "--done-by") ?? "human", run: box.runtime, window: noWindow,
      });
      if (!result.ok) throw new Error(`declined: ${result.reason}`);
      return { status: 0, stdout: JSON.stringify(result.view) };
    }
    throw new Error(`the ported task layer does not answer ${command} yet`);
  } catch (error) {
    // The vendored CLI prints {"error": ...} and exits 1 when a command fails.
    return { status: 1, stdout: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) };
  }
};
