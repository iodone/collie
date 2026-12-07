// What one machine knows of itself (runs there): its processes, what is stuck, what uses it
// most, the worktrees finished tasks left behind, and its news log. IO only; the judging is the
// kernel's.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { LEFTOVER_MS, stuckRows, topRows, type Json } from "../../kernel/home.ts";
import { sampleMachine } from "../machine/sample.ts";
import { coordinatorIn } from "../herdr/launch.ts";
import { isTaskList, readList, storeFiles, type StoreRoot } from "../task/store.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";

const REMOTE = 'exec "$HOME/.local/bin/herdr-task" "$@"';

/** ps times ([[dd-]hh:]mm:ss[.xx]) in seconds. */
export function secs(text: string): number {
  const trimmed = text.trim();
  const dash = trimmed.lastIndexOf("-");
  const days = dash >= 0 ? trimmed.slice(0, dash) : "";
  const rest = dash >= 0 ? trimmed.slice(dash + 1) : trimmed;
  let s = 0;
  for (const part of rest.split(":").filter(Boolean)) s = s * 60 + Number(part);
  return s + (days ? Number(days) * 86_400 : 0);
}

/** This user's processes: [{pid, name, args, up (s), cpu_s, cpu (%), rss (bytes)}]. */
export function processes(): Json[] {
  let out = "";
  try {
    out = spawnSync("ps", ["-axo", "pid=,uid=,etime=,time=,pcpu=,rss=,args="], { encoding: "utf8", timeout: 10_000 }).stdout ?? "";
  } catch {
    return [];
  }
  const me = process.getuid?.() ?? -1;
  const rows: Json[] = [];
  for (const line of out.split("\n")) {
    const f = line.trim().split(/\s+/, 7);
    if (f.length < 7 || !/^\d+$/.test(f[0]) || Number(f[1]) !== me) continue;
    try {
      const args = f[6].split(/\s+/).filter(Boolean).join(" ").slice(0, 120);
      rows.push({
        pid: Number(f[0]), up: Math.floor(secs(f[2])), cpu_s: Math.floor(secs(f[3])), cpu: Number(f[4]),
        rss: Number(f[5]) * 1024, args, name: basename(f[6].trim().split(/\s+/)[0]),
      });
    } catch { /* not a row */ }
  }
  return rows;
}

/** Task worktrees (<worktrees>/<repo>/<branch>) whose task finished more than LEFTOVER_MS ago,
 *  or that no task here knows: [{path, task, state, days, dirty}]. */
export function leftoverWorktrees(input: { root: StoreRoot; worktrees: string; home: string; now: number }): Json[] {
  const known = new Map<string, [string, Json]>();
  for (const path of storeFiles(input.root)) {
    const data = readList(path);
    if (!isTaskList(data)) continue;
    for (const task of data!.tasks ?? []) {
      if (task.worktree) known.set(realpathSync(task.worktree), [`${data!.prefix || "T"}-${task.id}`, task]);
    }
  }
  const out: Json[] = [];
  let repos: string[] = [];
  try { repos = readdirSync(input.worktrees).sort(); } catch { repos = []; }
  for (const repo of repos) {
    let branches: string[] = [];
    try { branches = readdirSync(join(input.worktrees, repo)).sort(); } catch { continue; }
    for (const branch of branches) {
      const path = join(input.worktrees, repo, branch);
      if (!existsSync(path) || !statSync(path).isDirectory()) continue;
      const [ref, task] = known.get(realpathSync(path)) ?? [null, null];
      if (task && (task.state !== "done" || input.now - (task.done_at ?? input.now) < LEFTOVER_MS)) continue;
      if (!task) {
        try {
          if (input.now - Math.floor(statSync(path).mtimeMs) < LEFTOVER_MS) continue;
        } catch { continue; }
      }
      const status = spawnSync("git", ["-C", path, "status", "--porcelain"], { encoding: "utf8" });
      out.push({
        path: path.replace(input.home, "~"), task: ref, state: task?.state ?? null,
        days: task ? Math.floor((input.now - (task.done_at ?? input.now)) / 86_400_000) : null,
        dirty: status.status === 0 ? Boolean((status.stdout ?? "").trim()) : null,
      });
    }
  }
  return out;
}

/** This machine's facts: {home, at, space?, assistant?, news?, health, top, stuck, worktrees}.
 *  candidates: [[space id, folder]] of this machine's spaces; the first at the home folder is
 *  the home space. since: news log lines after this time (ms). */
export async function localReport(input: {
  root: StoreRoot; home: string; worktrees: string; now: number; run: RuntimeRunner;
  candidates?: [string, string | null][]; since?: number | null; newsOnly?: boolean;
}): Promise<Json> {
  const out: Json = { home: input.home, at: input.now };
  const real = realpathSync(input.home);
  const space = (input.candidates ?? []).find(([, folder]) => folder && realpathSync(folder) === real)?.[0] ?? null;
  if (space) {
    out.space = space;
    out.assistant = await coordinatorIn(input.run, space);
  }
  if (input.since !== null && input.since !== undefined) {
    let log: Json[] = [];
    try { log = JSON.parse(readFileSync(join(input.root.dir, ".newslog.json"), "utf8")); } catch { log = []; }
    out.news = (Array.isArray(log) ? log : []).filter((x) => (x.at ?? 0) > input.since!);
  }
  if (!input.newsOnly) {
    const rows = processes();
    out.health = sampleMachine(input.home, input.now);
    out.top = topRows(rows);
    out.stuck = stuckRows(rows, input.now, process.pid);
    out.worktrees = leftoverWorktrees({ root: input.root, worktrees: input.worktrees, home: input.home, now: input.now });
  }
  return out;
}

/** Another machine's facts, asked over its herdr-core link. Throws when it can't be asked. */
export async function remoteReport(input: {
  machine: string; candidates: [string, string | null][]; since: number | null; newsOnly: boolean; run: RuntimeRunner; timeout?: number;
}): Promise<Json> {
  const timeout = input.timeout ?? 40;
  const args = ["home", "report", "--json", "--spaces", JSON.stringify(input.candidates)];
  if (input.since !== null) args.push("--since", String(input.since));
  if (input.newsOnly) args.push("--news-only");
  let out = "";
  try {
    out = await input.run("hc", ["exec", "--on", input.machine, "--timeout", String(timeout), "--", "sh", "-c", REMOTE, "sh", ...args]);
  } catch (error) {
    throw new Error(String(error instanceof Error ? error.message : error).trim().slice(-200) || "no answer");
  }
  const line = out.split("\n").reverse().find((l) => l.startsWith("{"));
  if (!line) throw new Error(out.trim().slice(-200) || "no answer");
  const data = JSON.parse(line);
  if (data.error) throw new Error(data.error);
  return data;
}

/** Whether machine `key` ("local" or its name) has a home Assistant: its own setting, else on
 *  for this computer only. */
export function homeOn(cfg: Json, key: string): boolean {
  const value = ((cfg.machines ?? {})[key] ?? {}).home;
  return typeof value === "boolean" ? value : key === "local";
}

/** This is the main machine: the Herdr window lives here. */
export const mainHere = (appHome: string): boolean => existsSync(join(appHome, "mods"));
