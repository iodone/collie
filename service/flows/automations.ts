// Automations: a folder's saved task and a trigger that adds it again, each time with a fresh
// agent — times (this machine's time zone), task events, or both. Agents make them with
// `auto ...`; the service's tick fires them.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { autoLine, autoRef, autoView, diffEvents, eventBrief, findAuto, fromText, matches, nextRun, parseOn, STALL_MS } from "../../kernel/automations.ts";
import { HOW, parseEvery, ruleOf, triggerWords } from "../../kernel/schedule.ts";
import { bare, settingsFor, settingsLayers } from "../../kernel/settings.ts";
import { starting, taskStatus } from "../../kernel/task-status.ts";
import { workerArgv } from "../../kernel/task-options.ts";
import { logReader } from "../../plugins/agent/words.ts";
import { agentRunning, detail, liveOfTask } from "../../plugins/herdr/agents.ts";
import { machineOf, type LaunchMachine } from "../../plugins/herdr/launch.ts";
import { clearPassState, readPassState, writePassState } from "../../plugins/state/pass-state.ts";
import { locate, openStore, readList, storeFiles, storePath, type Json, type Store, type StoreRoot } from "../../plugins/task/store.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { beginTask, worktreesOn } from "./task-again.ts";
import { waitReason } from "./task-wait.ts";

const RANK: Record<string, number> = { idle: 0, working: 1, done: 2, blocked: 3 };
const FEED_TIMEOUT_S = 40;

/** Where a --from automation's last look at its source's tasks is kept: one memo row per
 *  automation, never a copy on the entity. */
const FROM_SEEN = "from-seen";
const fromSeenScope = (store: Store, a: Json): string => `${store.loc.folder}:${autoRef(store.prefix, a)}`;

/** A task's status now: its stored state, or for running tasks the most urgent agent status
 *  (blocked > done > working > idle), or "stopped" when no agent is left. */
export function statusOf(task: Json, live: Json[]): string {
  if (task.state !== "running" && task.state !== "ready") return task.state;
  let best: string | null = null;
  for (const agent of live) {
    const raw = agent.status && typeof agent.status === "object" ? agent.status.state : agent.status;
    const st = typeof raw === "string" && raw in RANK ? raw : "idle";
    if (best === null || RANK[st] > RANK[best]) best = st;
  }
  if (task.state === "ready") return "ready";
  return best ?? "stopped";
}

export type AutoOptions = {
  root: StoreRoot; settings: Json; now: number; run: RuntimeRunner; home: string;
  machine: LaunchMachine; templates: string; worktreesRoot: string;
  /** Where the command was typed: its directory, its terminal, its Space. */
  cwd?: string; me?: string; space?: string;
  /** What an automation asks for when it fires. The entry records it; the judge decides whether a
   *  Task is created at all, and the service's own spawn path creates it. */
  onFire: (request: FireRequest) => Promise<FireOutcome>;
  /** Whether a Task is this automation's own, so it never sets itself off again. The service
   *  remembers what each Task it spawned was for; a Task row that still says so counts too. */
  ownsTask?: (automation: Json, ref: string) => boolean;
};

/** What fired, in the words the Task would start from and the launch it asked for. */
export type FireRequest = {
  folder: string; automation: Json; why: string; title: string; prompt: string;
  space: string; mode: "here" | "worktree"; agent: string | null; parent: string | null;
};
/** What the judge left: the Decision, the Task it spawned if any, and why nothing started. */
export type FireOutcome = { decision: string | null; task: string | null; error?: string };

/** How a task is now, as events read it. Another machine's come this way too (`auto feed`). */
export async function taskFacts(input: { store: Store; task: Json; run: RuntimeRunner; now: number; home: string }): Promise<Json> {
  const { store, task, now } = input;
  const live: Json[] = [];
  if (task.state === "running" || task.state === "ready") {
    for (const agent of (await liveOfTask(input.run, store.key(task), task.created_at)).agents) live.push(await detail(input.run, agent));
  }
  const working = live.filter(agentRunning);
  const projected = taskStatus(task, working, now, logReader({ task, now, home: input.home }));
  return {
    id: task.id, ref: store.ref(task), title: task.title, branch: task.branch ?? null, state: task.state,
    status: task.state === "running" ? statusOf(task, working) : task.state,
    needs: projected.needs,
    attention: task.attention ?? null, automation: task.automation ?? null,
    starting: Boolean(task.state === "running" && starting(task, now)),
  };
}

/** What happened to this folder's tasks since the last look: [(event, task)]. */
export async function eventsIn(input: { store: Store; seen: Json; run: RuntimeRunner; now: number; home: string }): Promise<[string, Json][]> {
  const facts: Json[] = [];
  for (const task of input.store.data.tasks) facts.push(await taskFacts({ ...input, task }));
  const byId = new Map(input.store.data.tasks.map((task) => [task.id, task]));
  return diffEvents(facts, input.seen, input.now).map(([event, f]) => [event, byId.get(f.id)!]);
}

/** This machine's folder's tasks as events read them: {folder, prefix, tasks: [facts]}. */
export async function feed(input: { root: StoreRoot; folder: string; run: RuntimeRunner; now: number; home: string }): Promise<Json> {
  const loc = locate(input.root, input.folder);
  const store = openStore(input.root, loc, false);
  try {
    const tasks: Json[] = [];
    for (const task of store.data.tasks) tasks.push(await taskFacts({ store, task, run: input.run, now: input.now, home: input.home }));
    return { folder: loc.folder, prefix: store.prefix, tasks };
  } finally {
    store.close(false);
  }
}

/** src's folder's tasks now (feed()), asked on its machine. Throws when it can't be asked. */
export async function fetchFeed(input: { source: Json; root: StoreRoot; run: RuntimeRunner; now: number; home: string }): Promise<Json> {
  if (!input.source.machine) return feed({ ...input, folder: input.source.folder });
  const out = await input.run("hc", ["exec", "--on", input.source.machine, "--timeout", String(FEED_TIMEOUT_S + 20), "--",
    "collie", "auto", "feed", "--folder", input.source.folder, "--json"]).catch(() => "");
  const line = out.split("\n").reverse().find((x) => x.startsWith("{"));
  let parsed: Json | null = null;
  try { parsed = line ? JSON.parse(line) : null; } catch { parsed = null; }
  if (parsed && Array.isArray(parsed.tasks)) return parsed;
  const last = out.trim().split("\n").at(-1) || `Couldn't ask ${input.source.machine}.`;
  throw new Error(parsed?.error ?? last.replace(/^[\w.]*Fail: /, ""));
}

/** At add or edit: checks --from's machine and folder, and takes the first look (from then on,
 *  every event is news). Unknown machine: refused. One that can't be asked now: a warning. */
export async function watchFrom(input: { store: Store; automation: Json; root: StoreRoot; run: RuntimeRunner; now: number; home: string }): Promise<string | null> {
  const source = input.automation.from;
  if (source.machine) {
    const names = (JSON.parse(await input.run("hc", ["machine", "ls", "--json"]).catch(() => "{}") || "{}").machines ?? []).map((machine: Json) => machine.name);
    if (!names.includes(source.machine)) {
      throw new Error(`No machine ${source.machine} is linked to this one` + (names.length > 0 ? ` (linked: ${names.join(", ")}).` : "."));
    }
  }
  let answered: Json;
  try {
    answered = await fetchFeed({ source, root: input.root, run: input.run, now: input.now, home: input.home });
  } catch (error) {
    if (!source.machine) throw error;
    return `couldn't ask ${source.machine} now (${error instanceof Error ? error.message : error}); its events count from the first answer.`;
  }
  const seen: Json = {};
  diffEvents(answered.tasks, seen, input.now);
  writePassState(input.root.db, FROM_SEEN, seen, fromSeenScope(input.store, input.automation));
  return null;
}

/** Every --from source the automations in these lists hear, asked at once: {fromText: feed or Error}. */
export async function feedsFor(input: { lists: Json[]; root: StoreRoot; run: RuntimeRunner; now: number; home: string }): Promise<Record<string, Json | Error>> {
  const sources = new Map<string, Json>();
  for (const list of input.lists) {
    for (const automation of list.automations ?? []) {
      if (automation.from && automation.on && !automation.paused) sources.set(fromText(automation.from), automation.from);
    }
  }
  const out: Record<string, Json | Error> = {};
  await Promise.all([...sources.entries()].map(async ([key, source]) => {
    try {
      out[key] = await fetchFeed({ source, root: input.root, run: input.run, now: input.now, home: input.home });
    } catch (error) { // one machine never stops the rest
      out[key] = error instanceof Error ? error : new Error(String(error).slice(0, 200));
    }
  }));
  return out;
}

/** The --from folder's events since this automation last looked: [(event, facts)]. Its record
 *  changes in the store (one save). */
export function fromEvents(input: { store: Store; automation: Json; feeds: Record<string, Json | Error>; now: number; root: StoreRoot }): [string, Json][] {
  const { store, automation: a } = input;
  const answer = (input.feeds ?? {})[fromText(a.from)];
  if (answer === undefined) return [];
  if (answer instanceof Error) {
    const error = { at: input.now, message: `Couldn't ask ${fromText(a.from)}: ${answer.message}`, kind: "from" };
    if (a.last_error?.message !== error.message) {
      a.last_error = error;
      store.dirty = true;
    }
    return [];
  }
  if (a.last_error?.kind === "from") delete a.last_error;
  const scope = fromSeenScope(store, a);
  const seen = readPassState(input.root.db, FROM_SEEN, scope);
  const before = JSON.stringify(seen, Object.keys(seen).sort());
  const out = diffEvents(answer.tasks, seen, input.now);
  const ids = new Set(answer.tasks.map((f: Json) => String(f.id)));
  for (const key of Object.keys(seen)) if (key !== "_init" && !ids.has(key)) delete seen[key];
  if (JSON.stringify(seen, Object.keys(seen).sort()) !== before) writePassState(input.root.db, FROM_SEEN, seen, scope);
  return out;
}

/** Adds the automation's task again and starts it (or queues it, as start would). Returns the
 *  task. A start that fails is the automation's last error, and the task needs the person. */
export async function fireAsk(input: AutoOptions & { automation: Json; folder: string; why: string; brief?: string | null }): Promise<FireOutcome> {
  const a = input.automation;
  let prompt = a.prompt || "";
  if (input.brief) prompt = prompt.trim() ? `${prompt.replace(/\s+$/, "")}\n\n${input.brief}` : input.brief;
  const kind = locate(input.root, input.folder).kind;
  const mode = a.mode ?? (worktreesOn({ settings: input.settings, folder: input.folder, kind }) ? "worktree" : "here");
  try {
    if (!a.space) throw new Error("It has no space to start in.");
    return await input.onFire({
      folder: input.folder, automation: a, why: input.why, title: a.title, prompt,
      space: a.space, mode, agent: a.agent ?? null, parent: a.parent ?? null,
    });
  } catch (error) {
    return { decision: null, task: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** What the judge left, as the automation's own state: when it last ran, what it started and why
 *  nothing did. The history itself is the ledger's. */
export function fireRecord(input: { store: Store; automation: Json; outcome: FireOutcome; now: number }): void {
  const { store, automation: a, now } = input;
  const outcome = input.outcome;
  if (outcome.error) a.last_error = { at: now, message: outcome.error, kind: "start" };
  else delete a.last_error;
  a.last_run = now;
  a.last_task = outcome.task;
  store.dirty = true;
}

export async function automationsPass(input: AutoOptions & { folder: string; seen: Json; report: Json; feeds?: Record<string, Json | Error> }): Promise<void> {
  const { seen, report, now } = input;
  const store = openStore(input.root, locate(input.root, input.folder));
  const autos = (store.data.automations ?? []).filter((a: Json) => !a.paused);
  const due: { a: Json; why: string; brief: string | null }[] = [];
  if (autos.length) {
    const layers = (space?: string | null) => settingsLayers({ settings: input.settings, folder: input.folder, ...(space ? { space } : {}) });
    const enabled = settingsFor(layers()).automations?.enabled !== false;
    const happened = autos.some((a: Json) => a.on && !a.from)
      ? await eventsIn({ store, seen, run: input.run, now, home: input.home }) : [];
    for (const a of autos) {
      const on = a.space ? settingsFor(layers(a.space)).automations?.enabled !== false : enabled;
      const whys: [string, string | null][] = [];
      if (a.every && a.next_run && now >= a.next_run) {
        a.next_run = nextRun(a.every, now);
        store.dirty = true;
        whys.push(["time", null]);
      }
      if (a.from) {
        // Another folder's: its record moves on also while it's off (Settings), as its own folder's does.
        for (const [event, facts] of a.on ? fromEvents({ store, automation: a, feeds: input.feeds ?? {}, now, root: input.root }) : []) {
          if (a.on.includes(event) && matches(a, facts)) {
            const where = a.from.machine ? `${a.from.machine}:` : "";
            whys.push([`${event}: ${where}${facts.ref}`, eventBrief(event, facts, a.from)]);
          }
        }
      } else {
        for (const [event, task] of happened) {
          // Its own tasks never set it off again (no endless chains).
          const own = input.ownsTask?.(a, store.ref(task)) ?? false;
          if ((a.on ?? []).includes(event) && !own && matches(a, task)) {
            whys.push([`${event}: ${store.ref(task)}`, eventBrief(event, { ref: store.ref(task), title: task.title })]);
          }
        }
      }
      if (!on) continue;
      for (const [why, brief] of whys) due.push({ a, why, brief });
    }
  }
  // The judge and the spawn take the task list themselves: this pass holds it while it asks.
  store.close(store.dirty);
  if (!due.length) return;
  const asked = [];
  for (const item of due) {
    asked.push({ ...item, outcome: await fireAsk({ ...input, automation: item.a, why: item.why, brief: item.brief }) });
  }
  const reopened = openStore(input.root, locate(input.root, input.folder));
  try {
    for (const { a, why, outcome } of asked) {
      const automation = (reopened.data.automations ?? []).find((candidate: Json) => candidate.id === a.id);
      if (!automation) continue;
      fireRecord({ store: reopened, automation, outcome, now });
      (report.fired ??= []).push({ folder: input.folder, automation: autoRef(reopened.prefix, automation), task: outcome.task, why });
    }
  } finally {
    reopened.close(reopened.dirty);
  }
}

/** The scheduler's round over the lists that have automations or tasks waiting on something:
 *  fires what is due and keeps each list's record of how its tasks were (.seen.json). */
export async function automationsRound(input: AutoOptions & { report: Json }): Promise<void> {
  const seenAll = readPassState(input.root.db, "seen");
  const lists = storeFiles(input.root).filter((data): data is Json => Boolean(data) && Boolean(data!.folder) && existsSync(data!.folder));
  const feeds = await feedsFor({ lists, root: input.root, run: input.run, now: input.now, home: input.home });
  for (const data of lists) {
    const tasks = data.tasks ?? [];
    const busy = tasks.some((task: Json) => task.state === "running" || task.state === "ready"
      || (task.state === "todo" && (task.scheduled_for || task.queued_at)));
    if (!busy && !data.automations) continue;
    const slug = storePath(input.root, data.folder).slug;
    await automationsPass({ ...input, folder: data.folder, seen: (seenAll[slug] ??= {}), feeds });
  }
  writePassState(input.root.db, "seen", seenAll);
}

export { autoLine, autoRef, autoView, findAuto, HOW, parseEvery, parseOn, ruleOf, STALL_MS, triggerWords, machineOf };

/** What sets an automation off, in words, as the panel and the CLI say it. */
const wordsOf = (a: Json): { every: Json | null; on?: string[]; from: string | null; match: string | null } =>
  ({ every: a.every ?? null, on: a.on ?? undefined, from: a.from ? fromText(a.from) : null, match: a.match ?? null });

// ---- the command an agent runs: auto add / edit / pause / resume / rm / run-now / show / list / feed

const flag = (args: string[], name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const positional = (args: string[], skip: Set<string>): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      if (!["--here", "--worktree", "--all", "--json"].includes(args[i]) && !skip.has(args[i])) i += 1;
      continue;
    }
    out.push(args[i]);
  }
  return out;
};

/** `auto ...` as the CLI takes it; the words it answers are the automations CLI's own. */
export async function autoCommand(input: AutoOptions & { args: string[] }): Promise<{ view?: Json; rows?: Json[]; feed?: Json; text: string }> {
  const [sub, ...rest] = input.args;
  const folder = flag(rest, "folder") ?? input.cwd ?? process.cwd();
  if (sub === "list") {
    const rows: Json[] = [];
    const folders = rest.includes("--all") ? storeFiles(input.root).filter((d): d is Json => Boolean(d?.automations && d.folder && existsSync(d.folder))) : [locate(input.root, folder)];
    for (const data of folders) {
      const loc = "tasks" in data ? locate(input.root, data.folder) : data;
      const store = openStore(input.root, loc, false);
      try {
        for (const a of store.data.automations ?? []) {
          rows.push(autoView({ prefix: store.prefix, folder: store.loc.folder, automation: a, enabled: settingsFor(settingsLayers({ settings: input.settings, folder: store.loc.folder, ...(a.space ? { space: a.space } : {}) })).automations?.enabled !== false }));
        }
      } finally {
        store.close(false);
      }
    }
    return { rows, text: rows.length > 0 ? rows.map(autoLine).join("\n") : "No automations." };
  }
  if (sub === "feed") {
    // Another machine's automation asks: this folder's tasks now. Reads only.
    return { feed: await feed({ root: input.root, folder, run: input.run, now: input.now, home: input.home }), text: "" };
  }

  const store = openStore(input.root, locate(input.root, folder));
  let text = "";
  // run-now closes this store and lets a reopened one save: what it holds is older than that.
  let handedOver = false;
  let view: Json;
  let warning: string | null = null;
  try {
    const autos = (store.data.automations ??= []);
    let a: Json;
    if (sub === "add") {
      const [title] = positional(rest, new Set());
      a = {
        id: store.data.auto_next ?? 1, title: String(title ?? "").trim(), prompt: "", created: input.now, paused: false,
        mode: store.loc.kind === "repo" ? "worktree" : "here",
      };
      await setAutoFields({ ...input, store, automation: a, args: rest, adding: true });
      if (!a.space) a.space = bare(input.space ?? process.env.HERDR_SPACE ?? "") || null;
      const me = input.me ?? process.env.HC_TERMINAL_ID;
      if (!a.parent && me) a.parent = me;
      store.data.auto_next = a.id + 1;
      autos.push(a);
      text = `${autoRef(store.prefix, a)} added: ${triggerWords(wordsOf(a))}.`;
      if (a.warning) text += `\nWarning: ${a.warning}`;
    } else {
      const [id] = positional(rest, new Set());
      a = findAuto({ prefix: store.prefix, folder: store.loc.folder, automations: autos }, String(id ?? ""));
      if (sub === "edit") {
        await setAutoFields({ ...input, store, automation: a, args: rest });
        text = `${autoRef(store.prefix, a)} saved: ${triggerWords(wordsOf(a))}.`;
        if (a.warning) text += `\nWarning: ${a.warning}`;
      } else if (sub === "pause") {
        a.paused = true;
        text = `${autoRef(store.prefix, a)} paused.`;
      } else if (sub === "resume") {
        a.paused = false;
        a.next_run = nextRun(a.every, input.now);
        text = `${autoRef(store.prefix, a)} resumed: ${triggerWords(wordsOf(a))}.`;
      } else if (sub === "rm") {
        autos.splice(autos.indexOf(a), 1);
        text = `${autoRef(store.prefix, a)} removed.`;
      } else if (sub === "run-now") {
        // The judge and the spawn take the task list themselves: this command lets it go first.
        const folder = store.loc.folder;
        const id = a.id;
        const prefix = store.prefix;
        store.close(false);
        const outcome = await fireAsk({ ...input, folder, automation: a, why: "run now" });
        const reopened = openStore(input.root, locate(input.root, folder));
        try {
          const target = (reopened.data.automations ?? []).find((candidate: Json) => candidate.id === id);
          if (target) fireRecord({ store: reopened, automation: target, outcome, now: input.now });
        } finally {
          reopened.close(reopened.dirty);
        }
        // The reopened store saved the record; what this one still holds is older than that.
        handedOver = true;
        text = outcome.task
          ? `${autoRef(prefix, a)} added ${outcome.task}` + (outcome.error ? `, but: ${outcome.error}` : ".")
          : `${autoRef(prefix, a)} asked the judge and no Task was created` + (outcome.error ? `: ${outcome.error}` : ".");
      } else if (sub === "show") {
        text = autoLine(autoView({ prefix: store.prefix, folder: store.loc.folder, automation: a, enabled: settingsFor(settingsLayers({ settings: input.settings, folder: store.loc.folder, ...(a.space ? { space: a.space } : {}) })).automations?.enabled !== false }));
      } else {
        throw new Error(`auto supports only add/edit/pause/resume/rm/run-now/show/list/feed, not ${sub}`);
      }
    }
    if (sub !== "show" && !handedOver) store.dirty = true;
    // The panel shows these as stored: what sets it off, in words.
    for (const x of autos) x.trigger = triggerWords(wordsOf(x));
    warning = a.warning ?? null;
    delete a.warning;
    view = autoView({ prefix: store.prefix, folder: store.loc.folder, automation: a, enabled: settingsFor(settingsLayers({ settings: input.settings, folder: store.loc.folder, ...(a.space ? { space: a.space } : {}) })).automations?.enabled !== false });
    if (warning) view.warning = warning;
    if (sub === "rm") view.removed = true;
  } finally {
    store.close(store.dirty && sub !== "show" && !handedOver);
  }
  return { view, text };
}

/** The fields `auto add` / `auto edit` set, with the refusals they answer. */
async function setAutoFields(input: AutoOptions & { store: Store; automation: Json; args: string[]; adding?: boolean }): Promise<void> {
  const { store, automation: a, args } = input;
  const title = flag(args, "title");
  if (title) a.title = title.trim();
  const prompt = flag(args, "prompt");
  if (prompt !== undefined) a.prompt = prompt;
  const promptFile = flag(args, "prompt-file");
  if (promptFile) a.prompt = readFileSync(promptFile, "utf8");
  const every = flag(args, "every");
  if (every !== undefined) {
    a.every = every.trim() && !["off", "none", "never"].includes(every.trim().toLowerCase()) ? parseEvery(every, input.now) : null;
    a.next_run = nextRun(a.every, input.now);
  }
  const on = flag(args, "on");
  if (on !== undefined) a.on = parseOn(on) || null;
  const match = flag(args, "match");
  if (match !== undefined) a.match = match.trim() || null;
  const from = flag(args, "from");
  if (from !== undefined) {
    let source: Json | null = null;
    const t = from.trim();
    if (t) {
      const m = /^([A-Za-z0-9][\w.-]*):(.+)$/.exec(t);
      source = m && !/^[A-Za-z]$/.test(m[1]) ? { machine: m[1], folder: m[2].trim() } : { machine: null, folder: locate(input.root, t).folder };
      if (!source.machine && source.folder === store.loc.folder) source = null; // its own folder: what it hears anyway
    }
    if (JSON.stringify(source) !== JSON.stringify(a.from ?? null)) {
      clearPassState(input.root.db, FROM_SEEN, fromSeenScope(store, a));
      if (source) {
        a.from = source;
        a.warning = await watchFrom({ store, automation: a, root: input.root, run: input.run, now: input.now, home: input.home });
      } else {
        delete a.from;
      }
    }
  }
  const agent = flag(args, "agent");
  if (agent) a.agent = agent;
  if (args.includes("--here") || args.includes("--worktree")) {
    if (args.includes("--worktree") && store.loc.kind !== "repo") throw new Error("Worktrees need a git repo.");
    a.mode = args.includes("--here") ? "here" : "worktree";
  }
  const space = flag(args, "space");
  if (space) a.space = bare(space);
  const parent = flag(args, "parent");
  if (parent) a.parent = parent;
  if (!a.every && !a.on) throw new Error(`Say when it runs: --every "weekdays 9:00" and/or --on ready,failed. ${HOW}`);
  if (a.from && !a.on) throw new Error("--from says whose task events set it off: give --on too (ready, failed, ...).");
  if (a.every?.kind === "once" && !a.next_run && input.adding) throw new Error("That time has passed.");
}
