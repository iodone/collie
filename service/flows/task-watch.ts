// Watching the agents a task launched — what the vendored `_track` process did, once, in the
// service's own loop.
//
// For every agent a task in flight still lists: its session is recorded while it runs, its end is
// marked when its terminal is gone, a resume that never attached gets a fresh agent, and an agent
// that never started says so. The per-agent memory a tracker kept (has it ever run, since when is
// it a shell, when was it launched) lives in the state this pass is given, so a restart of the
// service starts that memory again — as a restarted tracker would.

import { LABELS } from "../../kernel/labels.ts";
import { fit } from "../../kernel/task-status.ts";
import { agentRunning, detail } from "../../plugins/herdr/agents.ts";
import { refreshSessions } from "../../plugins/herdr/sessions.ts";
import type { LaunchMachine } from "../../plugins/herdr/launch.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, prefixesInUse, storePath, type Json, type Store, type StoreRoot } from "../../plugins/task/store.ts";
import { startAgain } from "./task-again.ts";

export type AgentWatch = { ranAgent: boolean; shellSince: number | null; launchAt: number };
export type WatchState = Map<string, AgentWatch>;
export const newWatchState = (): WatchState => new Map();

export type WatchOptions = {
  root: StoreRoot; settings: Json; run: RuntimeRunner; now: number; home: string;
  machine: LaunchMachine; templates: string; worktreesRoot: string; state: WatchState;
  /** The folder lists to watch; every list in the root when it is not given. */
  folders?: string[];
};
export type WatchResult = { ended: string[]; recovered: string[]; noted: string[] };

const parse = (text: string): Json | null => {
  try { const value = JSON.parse(text || "{}"); return value && typeof value === "object" ? value as Json : null; } catch { return null; }
};

/** Watches every agent of every task in flight, and does for each what its tracker did. */
export async function watchAgents(options: WatchOptions): Promise<WatchResult> {
  const result: WatchResult = { ended: [], recovered: [], noted: [] };
  const folders = options.folders ?? Object.values(prefixesInUse(options.root));
  for (const folder of folders) {
    let loc;
    try { loc = locate(options.root, folder); } catch { continue; }
    if (!storePath(options.root, loc.folder)) continue;
    const store = openStore(options.root, loc);
    let committed = false;
    const kills: string[] = [];
    try {
      for (const task of store.data.tasks ?? []) {
        if (task.state !== "running" && task.state !== "ready") continue;
        for (const row of task.agents ?? []) {
          if (row.ended) continue;
          const memory = options.state.get(row.address) ?? { ranAgent: Boolean(row.session), shellSince: null, launchAt: options.now };
          options.state.set(row.address, memory);

          const found = parse(await options.run("hc", ["get", String(row.address), "--json"]));
          if (!found || found.state !== "live") {
            // Its terminal is gone: the agent ended, whenever that was seen.
            row.ended = options.now;
            store.dirty = true;
            result.ended.push(String(row.address));
            options.state.delete(row.address);
            continue;
          }
          const terminal = await detail(options.run, found);
          if (agentRunning(terminal)) {
            memory.ranAgent = true;
            memory.shellSince = null;
            await refreshSessions({ store, task, live: [terminal], run: options.run, home: options.home });
            // A resume that is running but never attached to its session cannot be waited for.
            if (row.resume && !row.session && terminal.labels?.[LABELS.recovery] === "pending") {
              if (await recover({ ...options, store, task, row, terminal, kills })) result.recovered.push(String(row.address));
              else { row.ended = options.now; store.dirty = true; result.ended.push(String(row.address)); }
              continue;
            }
            continue;
          }

          // Only a shell is left.
          memory.shellSince ??= options.now;
          if (row.resume && options.now - memory.shellSince > 1000) {
            if (await recover({ ...options, store, task, row, terminal, kills })) result.recovered.push(String(row.address));
            else { row.ended = options.now; store.dirty = true; result.ended.push(String(row.address)); }
            continue;
          }
          const recovering = Boolean(row.resume || row.resume_failed || row.fallback_failed);
          if (!recovering && !memory.ranAgent && !row.session && options.now - (row.at || 0) > 15_000) {
            task.attention = "Agent failed to start; only its shell remains";
            store.dirty = true;
            result.noted.push(String(row.address));
          }
          if (options.now - memory.launchAt > 60_000) {
            row.ended = memory.shellSince;
            store.dirty = true;
            result.ended.push(String(row.address));
            options.state.delete(row.address);
          }
        }
      }
      committed = store.dirty;
    } finally {
      store.close(committed);
    }
    // The old terminal ends once the list that says so is saved.
    for (const address of kills) await options.run("hc", ["kill", address]);
  }
  return result;
}

/** A resume that never attached: mark it, start a fresh agent, and end the old terminal. */
async function recover(input: WatchOptions & { store: Store; task: Json; row: Json; terminal: Json; kills: string[] }): Promise<boolean> {
  const { store, task, row } = input;
  await input.run("hc", ["label", String(row.address), `${LABELS.recovery}=pending`]);
  if (row.resume_failed) return false;
  row.ended = row.ended || input.now;
  row.resume_failed = true;
  row.resume_failure = "Agent exited before the session resumed";
  const space = task.space || input.terminal.labels?.[LABELS.taskSpace] || input.terminal.labels?.[LABELS.space] || null;
  try {
    if (!space) throw new Error("Which space? Pass --space <space id>.");
    await startAgain({
      store, task, space, now: input.now, run: input.run, settings: input.settings,
      machine: input.machine, templates: input.templates, worktreesRoot: input.worktreesRoot,
      main: store.loc.folder, kind: store.loc.kind as "repo" | "folder", parent: row.parent ?? null,
    });
  } catch {
    task.attention = fit("Resume failed; fresh agent couldn't start");
    row.fallback_failed = true;
    store.dirty = true;
    return false;
  }
  store.dirty = true;
  input.kills.push(String(row.address));
  return true;
}
