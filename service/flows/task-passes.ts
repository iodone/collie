// The tick's passes over finished work: a Done task's agents end, a lost agent's log is found, a
// Done task is set aside, and a machine out of memory ends idle agents first.

import { statusWord } from "../../kernel/task-status.ts";
import { LABELS } from "../../kernel/labels.ts";
import { agentRunning, detail, liveOfTask } from "../../plugins/herdr/agents.ts";
import { findLostLogs, refreshSessions } from "../../plugins/herdr/sessions.ts";
import { sampleMachine } from "../../plugins/machine/sample.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, prefixesInUse, readList, storePath, type Json, type Store, type StoreRoot } from "../../plugins/task/store.ts";
import { settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { jsonText } from "../../kernel/format.ts";
import { existsSync, readFileSync, rmSync } from "node:fs";

const DONE_GRACE_MS = 60_000;
const DONE_WORKING_MS = 15 * 60_000;
const GUARD_MEMORY = 85;
const GUARD_ALERT_EVERY_MS = 30 * 60_000;
/** The terminal that runs the automations passes beside the service. The service runs them itself,
 *  so one that is still up is ended. */
const SCHEDULER = "herdr-automations";

export type PassOptions = {
  root: StoreRoot; settings: Json; now: number; run: RuntimeRunner; home: string; me?: string;
  /** What the machine is doing; read here when a caller does not say. */
  sample?: () => ReturnType<typeof sampleMachine>;
};
export type PassReport = Json;

const lists = (root: StoreRoot): { folder: string; data: Json }[] => {
  const out: { folder: string; data: Json }[] = [];
  for (const folder of Object.values(prefixesInUse(root))) {
    const data = readList(root, storePath(root, folder).slug);
    if (data && Array.isArray(data.tasks)) out.push({ folder, data });
  }
  return out;
};


/** hc kill / rm of a Done task's terminal, asked as its parent: a parent that ends its own child
 *  has seen the news, so no "exited" note is typed into the Coordinator. */
async function quietHc(run: RuntimeRunner, verb: "kill" | "rm", terminal: Json): Promise<boolean> {
  try {
    await run("hc", [verb, String(terminal.address)], {
      unset: ["HC_TERMINAL_ID"],
      ...(terminal.parent ? { env: { HC_TERMINAL_ID: String(terminal.parent) } } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

/** Ends what is left of one Done task's agents now, or what may end. */
async function endDone(input: PassOptions & { store: Store; task: Json; report: PassReport; pressed: boolean }): Promise<Json[]> {
  const { store, task, now } = input;
  const doneAt = task.done_at || 0;
  if (!input.pressed && now - doneAt < DONE_GRACE_MS) return [];
  const { agents } = await liveOfTask(input.run, store.key(task), task.created_at);
  const live: Json[] = [];
  for (const agent of agents) {
    const terminal = await detail(input.run, agent);
    if (terminal.address === input.me || terminal.labels?.[LABELS.role] === "coordinator") continue;
    live.push(terminal);
  }
  if (live.length === 0) {
    task.ended_at = now;
    store.dirty = true;
    return [];
  }
  await refreshSessions({ store, task, live, run: input.run, home: input.home });
  const ended: Json[] = [];
  for (const terminal of live) {
    if (agentRunning(terminal) && statusWord(terminal) === "working" && now - doneAt < DONE_WORKING_MS) continue;
    if (await quietHc(input.run, "kill", terminal)) ended.push(terminal);
  }
  if (ended.length > 0) {
    (input.report.ended ??= []).push({ task: store.ref(task), terminals: ended.map((terminal) => terminal.address) });
  }
  return ended;
}

/** Every Done task here with agents left ends them. */
export async function endDonePass(options: PassOptions & { pressed?: boolean; report?: PassReport }): Promise<string[]> {
  const report = options.report ?? {};
  const ended: Json[] = [];
  for (const { folder, data } of lists(options.root)) {
    if (!data.tasks.some((task: Json) => task.state === "done" && (task.ended_at || 0) <= (task.done_at || 1))) continue;
    const store = openStore(options.root, locate(options.root, folder));
    let committed = false;
    try {
      for (const task of store.data.tasks) {
        if (task.state === "done" && (task.ended_at || 0) <= (task.done_at || 1)) {
          ended.push(...await endDone({ ...options, store, task, report, pressed: Boolean(options.pressed) }));
        }
      }
      committed = store.dirty;
    } finally {
      store.close(committed);
    }
  }
  if (ended.length > 0) {
    // Ended terminals leave hc's list too (a moment after: hc rm takes finished ones only).
    await Bun.sleep(1000);
    for (const terminal of ended) await quietHc(options.run, "rm", terminal);
  }
  return ended.map((terminal) => String(terminal.address));
}

/** Finds the log of every ended task agent here whose session no pass saw, so its chat reads
 *  back after its terminal is gone. */
export async function lostLogsPass(options: PassOptions & { report?: PassReport }): Promise<string[]> {
  const report = options.report ?? {};
  const found: string[] = [];
  for (const { folder, data } of lists(options.root)) {
    const lost = (task: Json): boolean => (task.agents ?? []).some((agent: Json) =>
      Boolean(agent.ended || (task.state === "done" && (task.ended_at || 0) > (task.done_at || 0)))
      && !agent.log && !agent.log_looked);
    if (!data.tasks.some(lost)) continue;
    const store = openStore(options.root, locate(options.root, folder));
    let committed = false;
    try {
      for (const task of store.data.tasks) {
        if (!lost(task)) continue;
        if (findLostLogs({ store, task, home: options.home, now: options.now })) store.dirty = true;
        (report.logs_found ??= []).push(store.ref(task));
        found.push(store.ref(task));
      }
      committed = store.dirty;
    } finally {
      store.close(committed);
    }
  }
  return found;
}

/** Archive Done after as ms; null when off (0, "off", or not a number of days). */
export function archiveAfterMs(value: unknown): number | null {
  const found = /^\s*(\d+)(\s*days?)?\s*$/i.exec(value === null || value === undefined || value === false ? "" : String(value));
  const days = found ? Number(found[1]) : 0;
  return days > 0 ? days * 86_400_000 : null;
}

/** Archives Done tasks past their folder's Archive Done after, and brings back archived ones
 *  whose agent works again. */
export async function archivePass(options: PassOptions & { report?: PassReport }): Promise<{ archived: string[]; unarchived: string[] }> {
  const report = options.report ?? {};
  const archived: string[] = [];
  const unarchived: string[] = [];
  const t0 = options.now;
  let busy: Set<string> | null = null;
  for (const { folder, data } of lists(options.root)) {
    if (!data.tasks.some((task: Json) => task.state === "done" || task.archived)) continue;
    const ms = archiveAfterMs(settingsFor(settingsLayers({ settings: options.settings, folder })).tasks?.archive_after);
    const slug = storePath(options.root, folder).slug;
    const due = (task: Json): boolean => Boolean(ms && task.state === "done" && !task.archived && task.done_at
      && t0 - Math.max(task.done_at, task.unarchived || 0) >= ms && !busy?.has(`${slug}#${task.id}`));
    const back = (task: Json): boolean => Boolean(task.archived && (task.state !== "done" || busy?.has(`${slug}#${task.id}`)));
    if (busy === null) {
      // The tasks whose agents work or ask now: only those terminals are looked up.
      busy = new Set<string>();
      const listed = JSON.parse(await options.run("hc", ["ls", "--json"]) || "{}").terminals ?? [];
      for (const terminal of listed) {
        if (terminal.state !== "live" || !["working", "blocked"].includes(String(statusWord(terminal)))) continue;
        const key = JSON.parse(await options.run("hc", ["get", String(terminal.address), "--json"]).catch(() => "{}") || "{}").labels?.[LABELS.task];
        if (key) busy.add(String(key));
      }
    }
    if (!data.tasks.some((task: Json) => due(task) || back(task))) continue;
    const store = openStore(options.root, locate(options.root, folder));
    let committed = false;
    try {
      for (const task of store.data.tasks) {
        if (back(task)) {
          if (task.archived !== undefined) { delete task.archived; task.unarchived = t0; store.dirty = true; }
          unarchived.push(store.ref(task));
          (report.unarchived ??= []).push(store.ref(task));
        } else if (due(task)) {
          task.archived = t0;
          store.dirty = true;
          archived.push(store.ref(task));
          (report.archived ??= []).push(store.ref(task));
        }
      }
      committed = store.dirty;
    } finally {
      store.close(committed);
    }
  }
  return { archived, unarchived };
}


/** Ends a terminal that runs the automations passes beside the service: every pass it would run
 *  runs in the service's tick. Returns true when one was ended. */
export async function stopSchedulerPass(options: { run: RuntimeRunner; report?: PassReport }): Promise<boolean> {
  let scheduler: Json = {};
  try {
    scheduler = JSON.parse(await options.run("hc", ["get", SCHEDULER, "--json"]).catch(() => "{}") || "{}");
  } catch {
    return false;
  }
  if (scheduler.state !== "live") return false;
  for (const verb of ["kill", "rm"]) {
    try {
      await options.run("hc", [verb, SCHEDULER], { unset: ["HC_TERMINAL_ID"] });
    } catch { /* it is gone already */ }
  }
  if (options.report) options.report.scheduler_ended = SCHEDULER;
  return true;
}

/** The terminals an alert can be put on now that no scheduler runs: this machine's live
 *  Coordinators, the surfaces the person is working at. */
async function alertCarriers(run: RuntimeRunner): Promise<string[]> {
  let terminals: Json[] = [];
  try {
    terminals = JSON.parse(await run("hc", ["ls", "--json"]) || "{}").terminals ?? [];
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const terminal of terminals) {
    const address = String(terminal.address ?? "");
    if (!address || address.includes("/") || terminal.state !== "live") continue;
    try {
      const labels = JSON.parse(await run("hc", ["get", address, "--json"]).catch(() => "{}") || "{}").labels ?? {};
      if (labels[LABELS.role] === "coordinator") out.push(address);
    } catch { /* it ended meanwhile */ }
  }
  return out;
}

/** Past GUARD_MEMORY% memory in use, before oomd ends everything: idle agents of Done tasks end
 *  first, then the person is told. */
export async function memoryGuard(options: PassOptions & { storeDir: string; report?: PassReport }): Promise<void> {
  const report = options.report ?? {};
  const guardPath = `${options.storeDir.replace(/\/+$/, "")}/.memory-guard.json`;
  let guard: Json = {};
  try { guard = JSON.parse(readFileSync(guardPath, "utf8")); } catch { guard = {}; }
  const read = options.sample ?? (() => sampleMachine(options.home, options.now));
  let sample = read();
  if (sample.memory <= GUARD_MEMORY) {
    if (existsSync(guardPath)) { try { rmSync(guardPath); } catch { /* already gone */ } }
    return;
  }
  const ended = await endDonePass({ ...options, pressed: true, report });
  if (ended.length > 0) sample = read();
  report.memory_guard = { memory: sample.memory, ended };
  if (sample.memory <= GUARD_MEMORY || options.now - (guard.alerted || 0) < GUARD_ALERT_EVERY_MS) return;
  const terminals = JSON.parse(await options.run("hc", ["ls", "--json"]) || "{}").terminals ?? [];
  const agents = terminals.filter((terminal: Json) => !String(terminal.address).includes("/")
    && terminal.agent && !["bash", "zsh", "fish", "sh", "dash", "ksh", "tcsh", "csh"].includes(String(terminal.agent))).length;
  // No scheduler runs any more: the alert goes on this machine's live Coordinators, which every
  // Herdr client shows at once (the label `collie alert` sets on its own terminal).
  const carriers = await alertCarriers(options.run);
  if (!carriers.length) return;
  const alert = {
    id: Math.random().toString(16).slice(2, 10),
    at: options.now,
    title: `Memory at ${sample.memory}%`,
    body: (ended.length ? `Ended ${ended.length} finished agent${ended.length === 1 ? "" : "s"}. ` : "")
      + `${agents} agents still run here. New tasks wait. Close apps or finish tasks before the system ends them all.`,
    about: true,
    task: options.settings.here || "This computer",
  };
  let carried = false;
  for (const address of carriers) {
    try {
      await options.run("hc", ["label", address, `${LABELS.alert}=${jsonText(alert, { compact: true, ascii: false })}`]);
      carried = true;
    } catch { /* that terminal ended */ }
  }
  if (carried) {
    guard.alerted = options.now;
    report.memory_guard.alert = alert.title;
  }
  await Bun.write(guardPath, JSON.stringify(guard));
}
