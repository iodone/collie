// The ported task layer, as a parity runner: the same sandbox, the same commands, no vendor.

import { listTasks } from "../../service/flows/task-list.ts";
import { storeRoot } from "../../plugins/task/store.ts";
import { argValue } from "../../kernel/args.ts";
import type { StepRunner } from "./harness.ts";

export const serviceRun: StepRunner = (argv, box) => {
  const [command, ...rest] = argv;
  if (command !== "list") throw new Error(`the ported task layer does not answer ${command} yet`);
  const result = listTasks({
    root: storeRoot(box.env.COLLIE_TASK_STORE),
    folder: argValue(rest, "--folder"),
    all: rest.includes("--all"),
    slim: rest.includes("--slim"),
    archived: rest.includes("--archived"),
  });
  if (!result.ok) throw new Error(`the ported task layer declined this list: ${result.reason}`);
  return { status: 0, stdout: JSON.stringify(rest.includes("--all") ? result.groups : result.groups[0]) };
};
