// `switch`: a running or ready task gets another agent, and the one at work ends.
//
// The new agent continues the last session when it is the same kind of agent and the session is
// known; otherwise it takes over with a handoff.

import { bare } from "../../kernel/settings.ts";
import { agentArgvFrom } from "../../kernel/task-options.ts";
import { viewTask } from "../../kernel/task.ts";
import { LABELS } from "../../kernel/labels.ts";
import { agentRunning, detail, liveOfTask } from "../../plugins/herdr/agents.ts";
import { refreshSessions } from "../../plugins/herdr/sessions.ts";
import type { LaunchMachine } from "../../plugins/herdr/launch.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { startAgain } from "./task-again.ts";
import { resolveFolder } from "./task-show.ts";
import { logReader } from "../../plugins/agent/words.ts";
import { defaultSpace } from "../../plugins/herdr/space.ts";

export type SwitchOptions = {
  root: StoreRoot; settings: Json; folder?: string; ref: string; now?: number; run: RuntimeRunner;
  machine: LaunchMachine; templates: string; worktreesRoot: string; home: string;
  agent?: string; argv?: string; parent?: string; keep?: boolean; space?: string;
};
export type SwitchResult = {
  ok: true; view: Json;
  started: { terminal: string; space: string; parent: string | null; resumed: boolean };
  ended: string[];
} | { ok: false; reason: string };

/** switch's flags, as the command line carries them. */
export function switchFlagsFromArgv(rest: string[]): Pick<SwitchOptions, "agent" | "argv" | "parent" | "keep" | "space"> {
  const value = (name: string): string | undefined => {
    const index = rest.indexOf(name);
    return index >= 0 ? rest[index + 1] : undefined;
  };
  const flags: Pick<SwitchOptions, "agent" | "argv" | "parent" | "keep" | "space"> = { keep: rest.includes("--keep") };
  for (const [name, flag] of [["--agent", "agent"], ["--argv", "argv"], ["--parent", "parent"], ["--space", "space"]] as const) {
    const given = value(name);
    if (given !== undefined) flags[flag] = given;
  }
  return flags;
}

/** Gives a running or ready task another agent. */
export async function switchTask(options: SwitchOptions): Promise<SwitchResult> {
  const now = options.now ?? Date.now();
  const loc = locate(options.root, resolveFolder(options.root, options.folder, options.ref));
  const store = openStore(options.root, loc);
  let committed = false;
  const ended: string[] = [];
  try {
    const task = store.find(options.ref);
    const { agents } = await liveOfTask(options.run, store.key(task), task.created_at);
    const live: Json[] = [];
    for (const agent of agents) live.push(await detail(options.run, agent));
    const running = live.filter(agentRunning);
    if (running.length > 0) await refreshSessions({ store, task, live: running, run: options.run, home: options.home });
    const old = running.length > 0 ? running.at(-1) : null;
    const labels = old?.labels ?? {};
    // Its old agent's Space, the command's own, the task's, then the caller's: with none of them
    // there is no Space to switch in, and it says so.
    const space = labels[LABELS.taskSpace] || labels[LABELS.space] || (options.space ? bare(options.space) : null)
      || task.space || await defaultSpace(options.run);
    if (task.state !== "running" && task.state !== "ready") {
      throw new Error(`${store.ref(task)} is ${task.state}; only running or ready tasks can switch agents.`);
    }

    const started = await startAgain({
      store, task, space, now, run: options.run, settings: options.settings,
      machine: options.machine, templates: options.templates, worktreesRoot: options.worktreesRoot,
      main: loc.folder, kind: loc.kind, why: "agent switched",
      ...(options.agent ? { agent: options.agent } : {}),
      ...(options.argv !== undefined ? { argv: agentArgvFrom(options.argv) } : {}),
      parent: options.parent ?? null,
    });
    const view = viewTask({
      identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: loc.folder },
      task, running: [], known: false, now, mutable: false,
      read: logReader({ task, now, home: process.env.HOME ?? "" }),
    });
    // The new agent took over: end the old one, its terminal and shell and all, once the list is saved.
    if (old && !options.keep) ended.push(String(old.address));
    committed = true;
    return {
      ok: true, view,
      started: { terminal: started.agent.address, space, parent: started.agent.parent ?? null, resumed: started.resumed },
      ended,
    };
  } finally {
    store.close(committed);
    for (const address of ended) await options.run("hc", ["kill", address]);
  }
}
