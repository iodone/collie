// A task's own browser (HERD-57): each task has one agent-browser session, driven through
// herdr-browser (~/.config/herdr-app/bin), on the machine where the task runs. Its files are in
// ~/.herdr/browser: the profile folder <name> (sign-ins), <name>.task (its herdr.task key),
// <name>.used (the agent's or the person's last use), <name>.you (the person drives it), <name>.view
// (the panel's live viewer is wanted: it ends by itself once this goes stale). The tick closes:
// - a Done or removed task's browser, and forgets its sign-ins (the profile goes);
// - one idle longer than the machine's browser_idle_close minutes (Settings > Machines; 10 when not
//   set; 0 or "off": never), sign-ins kept. The agent's next command opens it again.

import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { machineOption } from "../../plugins/herdr/launch.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { readList, type StoreRoot } from "../../plugins/task/store.ts";

const IDLE_MIN = 10;
const YOU_FRESH_MS = 120_000; // as herdr-browser: a take-over the panel stopped refreshing has ended

type Json = Record<string, any>;

/** How long an idle browser may sit before it is closed; null when it never is. */
function idleMs(settings: Json): number | null {
  const value = Number.parseFloat(String(machineOption(settings, "browser_idle_close", IDLE_MIN)));
  if (!Number.isFinite(value)) return null;
  return value > 0 ? value * 60_000 : null;
}

/** The task a browser belongs to; `ok: false` when its list can't be read here (leave it alone). */
function taskOf(root: StoreRoot, key: string): { ok: boolean; task: Json | null } {
  const at = key.indexOf("#");
  if (at < 0) return { ok: true, task: null };
  let data: Json | null;
  try {
    data = readList(root, key.slice(0, at));
  } catch {
    return { ok: false, task: null };
  }
  if (!data) return { ok: true, task: null };
  return { ok: true, task: (data.tasks ?? []).find((task: Json) => String(task.id) === key.slice(at + 1)) ?? null };
}

const ageMs = (path: string, now: number): number | null => {
  try {
    return now - statSync(path).mtimeMs;
  } catch {
    return null;
  }
};

async function close(run: RuntimeRunner, browser: string, key: string): Promise<void> {
  try {
    await run(browser, ["--own", "--task", key, "close"]);
  } catch { /* it ended by itself */ }
}

/** The agent-browser sessions that are live now. */
async function liveSessions(run: RuntimeRunner): Promise<Set<string>> {
  const agentBrowser = Bun.which("agent-browser");
  if (!agentBrowser) return new Set();
  try {
    const listed = JSON.parse(await run(agentBrowser, ["session", "list", "--json"]));
    return new Set(listed?.data?.sessions ?? []);
  } catch {
    return new Set();
  }
}

/** Closes Done/removed tasks' browsers (forgetting sign-ins) and idle ones (keeping them). */
export async function browserPass(input: {
  home: string; settings: Json; taskRoot: StoreRoot; now: number; run: RuntimeRunner; report?: Json;
}): Promise<void> {
  const root = join(input.home, ".herdr", "browser");
  let names: string[];
  try {
    names = readdirSync(root).filter((name) => name.endsWith(".task") && !name.startsWith("."))
      .map((name) => name.slice(0, -5)).sort();
  } catch {
    return;
  }
  const browser = Bun.which("herdr-browser");
  if (!names.length || !browser) return;
  let live: Set<string> | null = null;
  const idle = idleMs(input.settings);
  for (const name of names) {
    let key: string;
    try {
      key = readFileSync(join(root, `${name}.task`), "utf8").trim();
    } catch {
      continue;
    }
    const found = taskOf(input.taskRoot, key);
    if (!found.ok) continue;
    if (!found.task || found.task.state === "done") {
      await close(input.run, browser, key);
      rmSync(join(root, name), { recursive: true, force: true });
      for (const extension of [".used", ".you", ".view", ".task"]) rmSync(join(root, `${name}${extension}`), { force: true });
      ((input.report ?? {}).browsers_forgotten ??= []).push(key);
      continue;
    }
    if (idle === null) continue;
    if (live === null) live = await liveSessions(input.run);
    if (!live.has(`herdr-${name}`)) continue;
    const you = ageMs(join(root, `${name}.you`), input.now);
    if (you !== null && you < YOU_FRESH_MS) continue;
    const used = ageMs(join(root, `${name}.used`), input.now);
    if (used === null || used >= idle) {
      await close(input.run, browser, key);
      ((input.report ?? {}).browsers_closed ??= []).push(key);
    }
  }
}

/** Whether this machine has a task browser at all: what the tick asks before it looks. */
export function hasTaskBrowser(home: string): boolean {
  try {
    return readdirSync(join(home, ".herdr", "browser")).some((name) => name.endsWith(".task") && !name.startsWith("."));
  } catch {
    return false;
  }
}
