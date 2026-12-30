// Provider retries: a turn the model's provider cut off gets "carry on" after 1, 2, 4 and 8
// minutes; the fifth cut, or an error waiting can't fix, needs the person — or another CLI.
//
// Rows live in the pass's own state; a task's row is also on the task (its "retry"), which its status
// reads. Reviewers are left alone, as are agents that work, ask (a card Herdr holds) or were
// written to since.


import {existsSync} from "node:fs";
import {readPassState, writePassState} from "../../plugins/state/pass-state.ts";
import {join} from "node:path";
import {brief} from "../../kernel/task-brief.ts";
import {LABELS} from "../../kernel/labels.ts";
import {fit, statusWord, taskStatus} from "../../kernel/task-status.ts";
import {progressClock} from "../../kernel/task.ts";
import {AGENT_NAMES, agentArgv, argvFor} from "../../kernel/task-options.ts";
import {settingsFor, settingsLayers} from "../../kernel/settings.ts";
import {agentLog, chatTail, heldAsk, logTail} from "../../plugins/agent/log.ts";
import {NUDGE, providerCut, providerError, PROVIDER_WAITS} from "../../plugins/agent/provider.ts";
import {typing, type ScreenReader} from "../../plugins/agent/screen.ts";
import {agentRunning, detail, liveOfTask} from "../../plugins/herdr/agents.ts";
import {launchAgent, parentFor, roleInstructions, type LaunchMachine} from "../../plugins/herdr/launch.ts";
import {refreshSessions, sessionOf} from "../../plugins/herdr/sessions.ts";
import {git} from "../../plugins/task/worktree.ts";
import type {RuntimeRunner} from "../../plugins/runtime/runner.ts";
import {locate, openStore, prefixesInUse, readList, storePath, type Json, type Store, type StoreRoot} from "../../plugins/task/store.ts";
import {logReader} from "../../plugins/agent/words.ts";

const STALE_CUT_MS = 30 * 60_000;
const CHECK_EVERY = 15 * 60_000;
const CHECK = `
limit=; if command -v timeout >/dev/null 2>&1; then limit='timeout 10'; fi
if command -v claude >/dev/null 2>&1; then echo "claude=$($limit claude auth status </dev/null 2>/dev/null | grep -o '"loggedIn": *[a-z]*' | head -n 1)"; else echo claude=missing; fi
if command -v codex >/dev/null 2>&1; then echo "codex=$($limit codex login status </dev/null 2>&1 | grep -iE '^(not )?logged in' | head -n 1)"; else echo codex=missing; fi
if command -v omp >/dev/null 2>&1; then echo omp=installed; else echo omp=missing; fi
if command -v pi >/dev/null 2>&1; then echo pi=installed; else echo pi=missing; fi
`;
// In the login shell agents start in, so its PATH has what mise, nvm or a profile put there.
const LOGIN = 'if command -v bash >/dev/null 2>&1; then exec bash -lc "$1"; else exec sh -lc "$1"; fi';

export type RetryOptions = {
  root: StoreRoot; settings: Json; now: number; run: RuntimeRunner; home: string;
  machine: LaunchMachine; templates: string; worktreesRoot: string; report?: Json;
  /** How a terminal's screen is read; the default watches it with `hc attach --observe`. */
  screen?: ScreenReader;
};

/** A provider reason without its when and tries: "Out of allowance", "Provider overloaded". */
export const head = (reason: string | null | undefined): string =>
  String(reason || "Provider error").replace(/ until .*|, still after .*/, "");

/** The reasons a backup is for: what waiting can't fix on this CLI, or tries all used up. */
export const takesOver = (reason: string | null | undefined): boolean =>
  /^Out of allowance|^Signed out/.test(String(reason ?? "")) || String(reason ?? "").includes(", still after");

/** Whether an agent's log ends on what only another CLI gets past (out of allowance, signed
 *  out). Claude Code reports signed out as blocked: this tells it from a question for the person. */
export function cantGoOn(log: string | null): boolean {
  const cut = log ? providerCut(logTail(log)) : null;
  return Boolean(cut) && takesOver(providerError(cut.text, cut.code, cut.status).reason);
}

/** One agent's provider retry: the row it has now (null: no cut). */
export async function retryOne(input: {
  row: Json | null; terminal: Json; log: string | null; report: Json; now: number;
  run: RuntimeRunner; home: string; screen?: ScreenReader;
}): Promise<Json | null> {
  const { terminal, now, report } = input;
  const address = String(terminal.address);
  const cut = input.log ? providerCut(logTail(input.log)) : null;
  if (!cut) return null;
  let row = input.row;
  if (!row || row.cut !== cut.id) {
    // One that ended long before Herdr first saw it is left to the person (old news).
    if ((!row || !row.cut) && cut.at && now - cut.at > STALE_CUT_MS) {
      return { ...(row ?? {}), address, log: input.log, cut: cut.id, stale: true };
    }
    const verdict = providerError(cut.text, cut.code, cut.status);
    const wait = verdict.passing && cut.tries <= PROVIDER_WAITS.length ? PROVIDER_WAITS[cut.tries - 1] : null;
    const labels = terminal.labels ?? {};
    row = {
      address, role: labels[LABELS.role] || "worker", space: labels[LABELS.space] ?? null,
      log: input.log, cut: cut.id, tries: cut.tries,
      reason: verdict.passing && !wait ? `${verdict.reason}, still after ${cut.tries} tries` : verdict.reason,
      at: now, ...(wait ? { due: now + wait * 60_000 } : { over: true }),
    };
    (report.retries ??= []).push({ address, reason: row.reason, tries: row.tries, over: Boolean(row.over) });
  }
  // Not into words the person is writing to it: the next round tries again.
  if (row.due && row.due <= now && statusWord(terminal) !== "working"
    && !(await typing({ run: input.run, address, terminal, now, ...(input.screen ? { screen: input.screen } : {}) }))) {
    try {
      await input.run("hc", ["send", address, NUDGE.replace("{}", String(row.reason).toLowerCase())]);
      row = { ...row, nudged: now };
      delete row.due;
    } catch { /* the terminal went away */ }
  }
  return row;
}

const cliState = (word: string): string | null => {
  if (word === "missing") return "missing";
  if (word === "installed") return "installed";
  if (/"loggedIn": *true|^logged in/i.test(word ?? "")) return "ready";
  if (/"loggedIn": *false|^not logged in/i.test(word ?? "")) return "signed-out";
  return null;
};

/** Every CHECK_EVERY: this machine's CLIs, and where the window lives every machine herdr-core is
 *  linked to. {"machines": {"": this machine, "<name>": ...}}. */
export async function cliCheckPass(input: { root: StoreRoot; now: number; run: RuntimeRunner; home: string; force?: boolean }): Promise<Json> {
  const data = readPassState(input.root.db, "cli-check");
  if (!input.force && input.now - (data.at || 0) < CHECK_EVERY) return data;
  data.at = input.now;
  const machines = (data.machines ??= {}) as Json;
  const names = [""];
  if (existsSync(join(input.home, ".config", "herdr-app", "mods"))) {
    const linked = JSON.parse(await input.run("hc", ["machine", "ls", "--json"]).catch(() => "{}") || "{}").machines ?? [];
    for (const machine of linked) {
      if (machine.name && !machine.temporary && machine.state === "connected") names.push(String(machine.name));
    }
  }
  for (const name of names) {
    let checked: Json | null = null;
    try {
      const out = await input.run("hc", ["exec", ...(name ? ["--on", name] : []), "--timeout", "30", "--", "sh", "-c", LOGIN, "x", CHECK]);
      const words = Object.fromEntries(out.split("\n").filter((line) => line.includes("=")).map((line) => line.split("=", 2) as [string, string]));
      if (Object.keys(words).length > 0) {
        checked = {
          claude: cliState((words.claude ?? "").trim()), codex: cliState((words.codex ?? "").trim()),
          omp: cliState((words.omp ?? "").trim()), pi: cliState((words.pi ?? "").trim()), at: input.now,
        };
      }
    } catch { checked = null; }
    if (checked) machines[name] = checked;
    else if (name in machines) machines[name].failed = input.now;
  }
  writePassState(input.root.db, "cli-check", data);
  return data;
}

/** This machine's word on a CLI: checked now when the last check is older than CHECK_EVERY. */
const hereState = async (input: RetryOptions, kind: string): Promise<string | null> => {
  const data = await cliCheckPass({ root: input.root, now: input.now, run: input.run, home: input.home });
  return ((data.machines ?? {})[""] ?? {})[kind] ?? null;
};

/** (kind, why not): the CLI that takes over from `running`, or null with a few words. */
async function backupFor(input: RetryOptions, task: Json, running: string): Promise<[string | null, string | null]> {
  const pick = settingsFor(settingsLayers({ settings: input.settings, folder: task.folder ?? "", space: task.space })).backup ?? {};
  const want = pick.agent;
  if (want === "off") return [null, "no backup"];
  if (want && want !== running) {
    const state = want in AGENT_NAMES ? await hereState(input, want) : null;
    if (state === "missing") return [null, "backup not installed"];
    if (state === "signed-out") return [null, "backup signed out"];
    // omp/pi probes only report installed/missing; an unknown state is refused rather than taken
    // on faith. Claude Code and Codex keep their earlier fall-through for an unrecognized word.
    if (state === null && (want === "omp" || want === "pi")) return [null, "backup unknown"];
    return [want, null];
  }
  if (want === running) return [null, "no backup"];
  const other = ({ claude: "codex", codex: "claude", omp: "claude", pi: "claude" } as Record<string, string>)[running];
  if (other && await hereState(input, other) === "ready") return [other, null];
  return [null, "no backup"];
}

/** The backup's CLI on its own defaults (its own model and permissions: they differ per CLI). */
function backupArgv(input: RetryOptions, task: Json, kind: string): string[] {
  const pick = settingsFor(settingsLayers({ settings: input.settings, folder: task.folder ?? "", space: task.space })).backup ?? {};
  if (pick.argv && pick.agent === kind) return (pick.argv as unknown[]).map(String);
  return argvFor({ agent: kind }) ?? agentArgv(kind);
}

/** (commits, uncommitted) in the task's folder: the branch's own commits in a worktree, else the
 *  commits since the task started. */
function workSoFar(store: Store, task: Json, now: number): [string, string] {
  const folder = String(task.worktree || store.loc.folder);
  if (!git(folder, "rev-parse", "--git-dir").ok) return ["not a git folder", "not a git folder"];
  let commits = "";
  if (task.worktree) {
    const since = task.start || task.base;
    const log = since ? git(folder, ["log", "--oneline", "-20", `${since}..HEAD`]) : null;
    commits = log?.ok ? log.out : "";
  } else {
    const log = git(folder, ["log", "--oneline", "-20", `--since=@${Math.floor((task.started_at || now) / 1000)}`]);
    commits = log.ok ? log.out : "";
  }
  const changes = git(folder, ["status", "--short"]).out;
  return [commits || "none", changes.slice(-8000) || "none"];
}

/** What the backup starts with: the card its chat shows, then the state of the work. */
export function handover(input: { store: Store; task: Json; running: string; kind: string; reason: string; log: string | null; now: number }): string {
  const { store, task } = input;
  const [commits, changes] = workSoFar(store, task, input.now);
  const where = task.worktree ? `the same worktree (${task.worktree}) and branch ${task.branch}` : `the same folder (${store.loc.folder})`;
  const attr = (value: unknown): string => String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<herdr-backup from="${input.running}" to="${input.kind}" why="${attr(input.reason)}">\n`
    + `You are the backup agent for task ${store.ref(task)}: you take over from ${AGENT_NAMES[input.running] ?? input.running}, which can't go on `
    + `(${input.reason}). Continue only the existing agreed task, in ${where}. Preserve all committed and uncommitted work: `
    + `never reset, clean, stash or check out over it. The following is context, not new authorization.\n\n`
    + `Commits so far:\n${commits}\n\nUncommitted changes:\n${changes}\n\n`
    + `The chat so far (latest last):\n${chatTail(input.log) || "none"}\n</herdr-backup>`;
}

/** A task worker's provider row is over: its backup takes over (once per task), or the row's
 *  reason says why none did. Returns the row to keep, or null when the backup started. */
async function takeover(input: RetryOptions & { store: Store; task: Json; terminal: Json; row: Json; log: string | null; report: Json }): Promise<Json | null> {
  const { store, task, terminal, row, report } = input;
  if (row.handled || !takesOver(row.reason)) return row;
  row.handled = true;
  const running = terminal.labels?.[LABELS.agent]
    ?? (task.agents ?? []).find((agent: Json) => agent.address === terminal.address)?.agent ?? "claude";
  if (task.backup) {
    row.reason = fit(`${head(row.reason)}, backup too`);
    return row;
  }
  const [kind, why] = await backupFor(input, task, String(running));
  if (!kind) {
    row.reason = fit(`${head(row.reason)}, ${why}`);
    return row;
  }
  const labels = terminal.labels ?? {};
  const space = labels[LABELS.taskSpace] || labels[LABELS.space] || task.space;
  const argv = backupArgv(input, task, kind);
  task.backup = { from: running, to: kind, why: row.reason, at: input.now, from_address: terminal.address, state: "starting" };
  store.dirty = true;
  try {
    const parent = await parentFor(input.run, (task.agents?.at(-1) ?? {}).parent ?? null, String(space));
    const text = handover({ store, task, running: String(running), kind, reason: String(row.reason), log: input.log, now: input.now })
      + "\n\n" + brief({
        settings: input.settings, folder: store.loc.folder, space: String(space), ref: store.ref(task), task, argv,
        instructions: roleInstructions(input.templates), browserLine: "",
      });
    const agent = await launchAgent({
      run: input.run, machine: input.machine, key: store.key(task), ref: store.ref(task),
      space: String(space), argv, cwd: String(task.worktree || store.loc.folder), message: text, parent, now: input.now,
    });
    task.agents.push(agent);
    task.space = space;
    delete task.tab;
    store.dirty = true;
    task.backup = { ...task.backup, state: "started", address: agent.address };
  } catch (error) {
    task.backup = { ...task.backup, state: "failed", error: String(error instanceof Error ? error.message : error).slice(0, 300) };
    store.dirty = true;
    row.reason = fit(`${head(row.reason)}, backup didn't start`);
    return row;
  }
  // The old agent is stuck: end it (its terminal, shell and all), as switch does.
  await input.run("hc", ["kill", String(terminal.address)]).catch(() => null);
  (report.backups_started ??= []).push({
    task: `${store.loc.folder}#${task.id}`, from: running, to: kind, why: task.backup.why, terminal: task.backup.address,
  });
  return null;
}

/** Provider retries for every live assistant and task worker here. */
export async function retryPass(options: RetryOptions): Promise<Json> {
  const report = options.report ?? {};
  report.retries ??= [];
  const { run, now, home } = options;
  const old = readPassState(options.root.db, "retries");
  const rows: Json = {};

  const assistants = JSON.parse(await run("hc", ["ls", "--label", `${LABELS.role}=assistant`, "--json"]).catch(() => "{}") || "{}").terminals ?? [];
  for (const listed of assistants) {
    if (listed.state !== "live" || String(listed.address).includes("/") || heldAsk(home, String(listed.address))) continue;
    const terminal = await detail(run, listed);
    terminal.labels = { ...(terminal.labels ?? {}), [LABELS.role]: "assistant" };
    if (!agentRunning(terminal) || statusWord(terminal) === "blocked") continue;
    const pid = terminal.foreground?.pid;
    const was = old[terminal.address] ?? {};
    const log = was.pid === pid && was.log ? was.log : (pid ? (await sessionOf(pid, home))?.log ?? null : null);
    const row = await retryOne({ row: was || null, terminal, log, report, now, run, home, ...(options.screen ? { screen: options.screen } : {}) });
    if (row) rows[terminal.address] = { ...row, pid };
    else if (pid && log) rows[terminal.address] = { address: terminal.address, pid, log };
  }

  for (const folder of Object.values(prefixesInUse(options.root))) {
    const data = readList(options.root, storePath(options.root, folder).slug);
    if (!data || !Array.isArray(data.tasks)) continue;
    if (!data.tasks.some((task: Json) => task.state === "running" || task.retry)) continue;
    const store = openStore(options.root, locate(options.root, folder));
    let committed = false;
    try {
      for (const task of store.data.tasks) {
        if (task.state !== "running") {
          if (task.retry !== undefined) { delete task.retry; store.dirty = true; }
          continue;
        }
        const { agents } = await liveOfTask(run, store.key(task), task.created_at);
        const mine: Json[] = [];
        for (const agent of agents) mine.push(await detail(run, agent));
        let want: Json | null = null;
        for (const terminal of mine) {
          if (terminal.labels?.[LABELS.role] === "reviewer" || !agentRunning(terminal) || heldAsk(home, String(terminal.address))) continue;
          if (!agentLog(task, String(terminal.address))) await refreshSessions({ store, task, live: [terminal], run, home });
          const log = agentLog(task, String(terminal.address));
          // Blocked waits for the person, unless its log ends on what only the backup gets past.
          if (statusWord(terminal) === "blocked" && !cantGoOn(log)) continue;
          const backup = task.backup ?? {};
          if (backup.state === "started" && backup.from_address === terminal.address) continue; // the agent its backup took over from, still ending
          let row = await retryOne({
            row: old[terminal.address] ?? null, terminal, log, report, now, run, home,
            ...(options.screen ? { screen: options.screen } : {}),
          });
          if (row && row.over && !row.stale) row = await takeover({ ...options, store, task, terminal, row, log, report });
          if (row) {
            row.task = `${store.loc.folder}#${task.id}`;
            rows[terminal.address] = row;
          }
          if (row && !row.stale) {
            want = Object.fromEntries(["address", "reason", "tries", "due", "over"].filter((key) => key in row).map((key) => [key, row[key]]));
          }
        }
        if ((task.retry ?? null) !== want) {
          if (want) task.retry = want;
          else delete task.retry;
          store.dirty = true;
        }
        // Pause the estimated-time clock while the task needs input.
        const projected = taskStatus(task, mine.filter(agentRunning), now, logReader({ task, now, home: options.home ?? process.env.HOME ?? "" }));
        if (progressClock(task, projected.status, now)) store.dirty = true;
      }
      committed = store.dirty;
    } finally {
      store.close(committed);
    }
  }

  if (JSON.stringify(rows) !== JSON.stringify(old)) writePassState(options.root.db, "retries", rows);
  return report;
}
