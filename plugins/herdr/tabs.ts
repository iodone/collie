// After a list gets its id prefix: each running task's tab starts with its new id.
//
// A name someone gave the tab is kept, only its old id ("#4", "HAT-4") swapped; elsewhere the id
// goes in front. A tab Herdr has not seen yet, or a machine without the window, is left for the
// machine that has it.

import { detail, liveOfTask } from "./agents.ts";
import { LABELS } from "../../kernel/labels.ts";
import { bare } from "../../kernel/settings.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";
import type { Json, Store } from "../task/store.ts";

/** Herdr's window, as far as renaming a tab goes. */
export type Window = {
  /** Whether this machine has the window at all. */
  has: () => boolean;
  /** The tabs it shows, by their bare id, with the names they carry. */
  tabs: () => Map<string, string>;
  /** Names one tab, once Herdr has seen it; false when it could not. */
  rename: (tab: string, name: string) => boolean;
};

const parse = (text: string): Json | null => {
  try { const value = JSON.parse(text || "{}"); return value && typeof value === "object" ? value as Json : null; } catch { return null; }
};

/** The window on this machine: it names a tab with `herdr-app do tab.rename`, and keeps trying
 *  for a couple of seconds, because a tab appears only once its agent's labels are read. */
export const realWindow: Window = {
  has: () => Boolean(Bun.which("herdr-app")),
  tabs: () => {
    const names = new Map<string, string>();
    const listed = parse(Bun.spawnSync(["herdr-app", "ls"], { timeout: 2_000, killSignal: "SIGKILL" }).stdout?.toString() ?? "");
    for (const space of listed?.spaces ?? []) {
      for (const tab of space.tabs ?? []) names.set(bare(String(tab.id)), String(tab.name ?? ""));
    }
    return names;
  },
  rename: (tab, name) => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = Bun.spawnSync(["herdr-app", "do", "tab.rename", "--id", tab, "--name", name], { timeout: 1_000, killSignal: "SIGKILL" });
      if (result.exitCode === 0) return true;
      if (result.exitCode === null) return false;
      Bun.sleepSync(100);
    }
    return false;
  },
};

/** A machine without the window: nothing is renamed, and every pair is left for the machine that
 *  has it. */
export const noWindow: Window = { has: () => false, tabs: () => new Map(), rename: () => false };

/** The tabs a task's live agents are in (hc ls leaves labels out: hc get has them). */
export async function taskTabs(store: Store, task: Json, run: RuntimeRunner): Promise<string[]> {
  const { agents } = await liveOfTask(run, store.key(task), task.created_at);
  const tabs = new Set<string>();
  for (const agent of agents) {
    const tab = (await detail(run, agent)).labels?.[LABELS.tab];
    if (tab) tabs.add(String(tab));
  }
  return [...tabs].sort();
}

/** Names a task's live agents' tabs; returns the pairs this machine could not name, for the one
 *  with the window. */
export async function nameTaskTabs(input: {
  store: Store; task: Json; run: RuntimeRunner; name: string; window?: Window;
}): Promise<{ tab: string; name: string }[]> {
  const window = input.window ?? realWindow;
  const tabs = await taskTabs(input.store, input.task, input.run);
  // Without the window there is nothing to try, and nothing to wait for either.
  if (!window.has()) return tabs.map((tab) => ({ tab, name: input.name }));
  return tabs.filter((tab) => !window.rename(tab, input.name)).map((tab) => ({ tab, name: input.name }));
}

/** Renames the tabs of a list that just got its prefix; returns the ones left for the machine
 *  with the window. */
export async function retagTabs(input: { store: Store; run: RuntimeRunner; window?: Window }): Promise<{ tab: string; name: string }[]> {
  const { store, run } = input;
  const window = input.window ?? realWindow;
  const names = window.has() ? window.tabs() : new Map<string, string>();
  const pairs: [string, string][] = [];
  for (const task of store.data.tasks ?? []) {
    const title = `Driver@${store.ref(task)} ${task.title}`;
    for (const tab of await taskTabs(store, task, run)) {
      const old = names.get(tab);
      if (old === undefined || /^\d+$/.test(old)) { pairs.push([tab, title]); continue; }
      const rest = old.replace(/^(#\d+|[A-Z]+\d*-\d+)\s*/, "");
      pairs.push([tab, `Driver@${store.ref(task)} ${rest}`.trim()]);
    }
  }
  return pairs.filter(([tab, name]) => tab && !window.rename(tab, name)).map(([tab, name]) => ({ tab, name }));
}
