// Autopilot: a space's Coordinator woken on a schedule or by events, with the heartbeat it works
// from. The service's tick queues a wake when its time came or an event it hears, sends the
// waiting one to its idle Coordinator, and settles a delivered one when its turn ends.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { blank, directionOf, everywhereView, heartbeatOf, HEARTBEAT_MAX, IDLE_AFTER_MS, lineOf, logWake, OWN_WORDS, PENDING_MAX_MS, queue, resolve, setValues, syncState, TURN_MAX_MS, triggerOf, view, when } from "../../kernel/autopilot.ts";
import { writeAutopilot } from "../../plugins/autopilot/settings.ts";
import { readSettings, settingsPath } from "../../plugins/state/files.ts";
import { runtimeJson } from "../../plugins/runtime/runner.ts";
import { nextRun } from "../../kernel/automations.ts";
import { parseEvery, ruleOf } from "../../kernel/schedule.ts";
import { bare } from "../../kernel/settings.ts";
import { statusWord } from "../../kernel/task-status.ts";
import { agentRunning } from "../../plugins/herdr/agents.ts";
import { coordinatorIn } from "../../plugins/herdr/launch.ts";
import { newsSend } from "../../plugins/agent/news.ts";
import { typing, type ScreenReader } from "../../plugins/agent/screen.ts";
import { ensureHeartbeat, heartbeatPath, heartbeatWords, withState, anyOn } from "../../plugins/autopilot/state.ts";
import { locate, openStore, readList, storeFiles, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { eventsIn } from "./automations.ts";

export type AutopilotOptions = {
  root: StoreRoot; cfg: Json; now: number; run: RuntimeRunner; home: string; report?: Json; screen?: ScreenReader;
  /** The terminal the command was typed in, when it was typed in one. */
  me?: string;
};

/** Ready tasks with todo dependency chains behind them, for the wake's context. */
export function waiting(input: { root: StoreRoot; space: string; record: Json }): string[] {
  const out: string[] = [];
  for (const data of storeFiles(input.root)) {
    const tasks: Json[] = data.tasks ?? [];
    const mine = (task: Json): boolean => bare(task.space ?? "") === input.space || (!task.space && data.folder === input.record.folder);
    if (!tasks.some(mine)) continue;
    const ref = (task: Json): string => `${data.prefix ?? ""}-${task.id}`;
    for (const task of tasks) {
      if (task.state !== "ready" || !mine(task)) continue;
      const behind: Json[] = [];
      const look = [ref(task)];
      while (look.length > 0) {
        const dependency = look.shift()!;
        for (const other of tasks) {
          if ((other.depends_on ?? []).includes(dependency) && other.state === "todo" && !behind.includes(other)) {
            behind.push(other);
            look.push(ref(other));
          }
        }
      }
      if (behind.length > 0) {
        const names = behind.map(ref);
        const listed = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
        out.push(`${ref(task)} is Ready, waiting on the person's Accept; ${listed} wait${behind.length === 1 ? "s" : ""} behind it`);
      }
    }
  }
  return out;
}

/** The wake: one tagged message. The chat shows it as one quiet line, never its words, then the
 *  Coordinator's answer or "nothing new". */
export function message(input: { root: StoreRoot; cfg: Json; space: string; record: Json; reasons: string[]; now: number; home: string }): string {
  const { record: a, space, now, home } = input;
  const path = heartbeatPath(home);
  const fileWords = existsSync(path) ? heartbeatWords(path) : null;
  const [words, where] = heartbeatOf({ cfg: input.cfg, space, fileWords });
  let beat = blank(words) ? "" : words.trim();
  const src = ({ space: "this space's own, Shepherdr settings > Autopilot",
    everywhere: "Everywhere's, Shepherdr settings > Autopilot" } as Record<string, string>)[where] ?? path.replace(home, "~");
  if (beat.length > HEARTBEAT_MAX) beat = beat.slice(0, HEARTBEAT_MAX) + (where === "file" ? `\n… (cut here: read the rest in ${path})` : "\n… (cut here)");
  const progress = a.progress;
  const prog = progress ? `Saved progress (${when(progress.at)}):\n${progress.text}` : "Saved progress: none yet (this is the first wake).";
  const why = input.reasons[0] + (input.reasons.length > 1 ? ` (also: ${input.reasons.slice(1).join(", ")})` : "");
  const waits = waiting({ root: input.root, space, record: a }).map((line) => `- ${line}`).join("\n");
  const aim = directionOf(space, input.cfg);
  const aimWords = aim ? `Direction (set by the person, Shepherdr settings > Autopilot): ${aim}`
    : "Direction: none set. Work out what matters most from the project itself: its README, docs and goals, "
      + "recent commits and merged tasks, open issues and PRs, and what the person asked for lately.";
  let body = `Autopilot wake: ${why}, ${when(now)}.\n`
    + "You are on Autopilot in this space: you drive it forward and decide on your own; the person steers "
    + "later. Never ask the person a question on a wake: make every call yourself (product and taste choices "
    + "too: pick the best option and say in one line what you chose and why), answer workers' questions "
    + "yourself and unblock them. The one exception is a take-over: something irreversible or outside this "
    + "space that can't wait (spending money, deploying or publishing, deleting data, credentials, a security "
    + "problem) or being stuck after retrying twice: don't do it, send one collie alert send \"<what>\" "
    + "--body \"<why>\", say it in one line and carry on with other work. A problem in Shepherdr itself is no question either: note it with collie feedback send \"<one line>\" --details \"…\" --later "
    + "and offer it once the person is back. Read the heartbeat, the "
    + "direction and your saved progress below, look at the tasks (collie task list --json), and do the most "
    + "useful work the heartbeat permits: unblock and check what's open, start what's ready to start, and, "
    + "unless the heartbeat says otherwise, look at the project and add and start the next most valuable "
    + "tasks to push it toward the direction. Evaluate what the evidence shows, then save progress and your "
    + "next step with collie autopilot progress \"...\". When the heartbeat's stopping goal is met and proven: "
    + "collie autopilot complete \"evidence\" (this turns Autopilot off). A Ready task that others wait behind "
    + "never parks you: go on with work that doesn't need it (tasks outside its chain, within the heartbeat's "
    + "limits), and each wake it still holds them back, say in one line what waits on the person's Accept. "
    + "Saved progress records facts and your next step, never a limit or pace of your own: only the heartbeat "
    + "and the person set limits, and one in your saved progress that neither set doesn't apply (leave it out "
    + "when you save). Only when there's truly nothing worth doing (nothing to unblock, check or start, and no "
    + "next task worth adding): save progress saying so, and end with <hc no-reply why=\"...\"/>, its why one "
    + "short line of what you checked and what it waits on (the chat shows it on the wake's line), never a "
    + "bare <hc no-reply/>.\n\n"
    + `Heartbeat (${src}):\n${beat || "(not written yet: tell the person Autopilot has no heartbeat yet, and do nothing else)"}\n\n`
    + `${aimWords}\n\n`
    + (waits ? `Waiting on the person:\n${waits}\n\n` : "")
    + prog;
  body = body.replaceAll("</herdr-autopilot", "</ herdr-autopilot");
  const reason = input.reasons[0].replaceAll('"', "'");
  return `<herdr-autopilot reason="${reason}" space="${space}">\n${body}\n</herdr-autopilot>`;
}

/** Sends the waiting wake when the space's Coordinator is live and idle. Returns what happened, or
 *  null when it still waits. */
export async function deliver(input: AutopilotOptions & { space: string; record: Json }): Promise<string | null> {
  const { record: a, space, now, run } = input;
  const pending = a.pending as Json | undefined;
  if (!pending || a.inflight) return null;
  const to = await coordinatorIn(run, space);
  const terminal = to ? JSON.parse(await run("hc", ["get", to, "--json"]).catch(() => "null") || "null") : null;
  if (!terminal || terminal.state !== "live" || !agentRunning(terminal)) {
    if (now - pending.at > PENDING_MAX_MS) {
      delete a.pending;
      logWake(a, pending.reasons[0], "Missed: no Coordinator was running", now);
      return "missed";
    }
    pending.note = "Waiting for its Coordinator to run";
    return null;
  }
  const word = statusWord(terminal);
  if (word === "working" || word === "blocked") {
    pending.note = word === "working" ? "Waiting for its Coordinator to be idle" : "Waiting: its Coordinator asks you something";
    return null;
  }
  if (await typing({ run, address: to!, terminal, now, ...(input.screen ? { screen: input.screen } : {}) })) {
    pending.note = "Waiting: you're writing to its Coordinator";
    return null;
  }
  if (!(await newsSend({ run, address: to!, text: message({ ...input, space, record: a, reasons: pending.reasons }), now, home: input.home, check: false, ...(input.screen ? { screen: input.screen } : {}) }))) {
    pending.note = "Waiting: its Coordinator couldn't take it yet";
    return null;
  }
  delete a.pending;
  a.inflight = { at: now, reason: pending.reasons[0], to, turn: terminal.turn || 0 };
  logWake(a, pending.reasons[0], "Delivered", now);
  return "delivered";
}

/** A delivered wake's turn ended: its outcome. */
export async function settle(input: AutopilotOptions & { record: Json }): Promise<void> {
  const { record: a, now, run } = input;
  const inflight = a.inflight as Json | undefined;
  if (!inflight) return;
  const terminal = JSON.parse(await run("hc", ["get", inflight.to, "--json"]).catch(() => "null") || "null") ?? {};
  const gone = terminal.state !== "live" || !agentRunning(terminal);
  // Its turn counted, or (should the count miss it) the Coordinator idle a while after the wake:
  // closed either way, so the header leaves "Waking" and the next wake can go.
  const st = statusWord(terminal);
  const settledSince = (st === "idle" || st === "done") && (terminal.status_ms || 0) > inflight.at;
  const ended = st !== "working"
    && ((terminal.turn || 0) > inflight.turn || settledSince || ((st === "idle" || st === "done") && now - inflight.at > IDLE_AFTER_MS));
  if (!(gone || ended || now - inflight.at > TURN_MAX_MS)) return;
  delete a.inflight;
  const saved = (a.progress?.at ?? 0) >= inflight.at;
  const outcome = (gone ? "Coordinator stopped" : ended ? "Turn ended" : "No turn end seen")
    + (saved ? ", progress saved" : ", no progress saved");
  const last = a.last_wake as Json | undefined;
  if (last && last.at && last.at >= inflight.at - 1000 && last.outcome === "Delivered") {
    last.outcome = outcome;
    if (a.wakes?.length) a.wakes[a.wakes.length - 1] = last;
  } else {
    logWake(a, inflight.reason, outcome, inflight.at);
  }
}

/** Task events since the last look that concern this space (its tasks, or its folder's tasks not
 *  started anywhere yet) among `events`: ["event:ready HAT-4", ...]. Records only, the first look. */
export async function eventsFor(input: AutopilotOptions & { space: string; record: Json; events: string[] }): Promise<string[]> {
  const { record: a, space } = input;
  const seenAll = (a.seen ??= {}) as Json;
  const out: string[] = [];
  for (const data of storeFiles(input.root)) {
    if (!data.folder || !existsSync(data.folder)) continue;
    const mine = (task: Json): boolean => bare(task.space ?? "") === space || (!task.space && data.folder === a.folder);
    // Its own folder always (so its first task added is news), others once they hold its tasks.
    if (data.folder !== a.folder && !(data.tasks ?? []).some(mine)) continue;
    const store = openStore(input.root, locate(input.root, data.folder), false);
    try {
      const seen = (seenAll[store.slug] ??= {}) as Json;
      for (const [event, task] of await eventsIn({ store, seen, run: input.run, now: input.now, home: input.home })) {
        // Added while a wake is at work: its own doing, not news.
        if (input.events.includes(event) && mine(task) && !(event === "added" && a.inflight)) {
          out.push(`event:${event} ${store.ref(task)}`);
        }
      }
    } finally {
      store.close(false);
    }
  }
  return out;
}

/** The round: due schedules and heard events queue a wake; a waiting wake goes to its idle
 *  Coordinator; a delivered one is settled when its turn ends. */
export async function autopilotPass(input: AutopilotOptions): Promise<void> {
  const report = input.report ?? {};
  await withState({ root: input.root, now: input.now }, async (d) => {
    if (anyOn(d)) ensureHeartbeat(input.home, false); // an earlier version's starter: today's (the old one kept as .bak)
    syncState({ d, cfg: input.cfg, now: input.now });
    for (const [space, record] of Object.entries(d.spaces ?? {}) as [string, Json][]) {
      const eff = resolve({ d, a: record, space, cfg: input.cfg, now: input.now });
      if (!eff.on) continue;
      await settle({ ...input, record });
      if (eff.every && record.next_run && input.now >= record.next_run) {
        record.next_run = nextRun(eff.every, input.now);
        queue(record, "schedule", input.now);
      }
      if (eff.events.length > 0) {
        for (const why of await eventsFor({ ...input, space, record, events: eff.events })) queue(record, why, input.now);
      }
      if (await deliver({ ...input, space, record }) === "delivered") {
        (report.autopilot ??= []).push({ space, to: record.inflight.to, why: record.inflight.reason });
      }
    }
  });
}

const VALUE_FLAGS = new Set(["--space", "--folder", "--every", "--on"]);

/** A command's own words: what isn't a flag or a flag's value. */
const positional = (args: string[]): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      if (VALUE_FLAGS.has(args[i])) i += 1;
      continue;
    }
    out.push(args[i]);
  }
  return out;
};

/** The space a command is about: --everywhere (null), --space, else the caller's (an Coordinator's
 *  own: its pane's, or its chat's). */
async function mySpace(input: { args: string[]; run: RuntimeRunner; me?: string }): Promise<string | null> {
  const at = input.args.indexOf("--space");
  if (input.args.includes("--everywhere")) {
    if (at >= 0 && input.args[at + 1]) throw new Error("Pass --space or --everywhere, not both.");
    return null;
  }
  if (at >= 0 && input.args[at + 1]) return bare(input.args[at + 1]);
  const me = input.me ?? process.env.HC_TERMINAL_ID;
  const terminal = me ? JSON.parse(await input.run("hc", ["get", me, "--json"]).catch(() => "null") || "null") : null;
  const space = terminal?.labels?.["herdr.space"] ?? terminal?.labels?.["herdr.coordinator.space"];
  if (!space) throw new Error("Which space? Run this as the space's Coordinator, or pass --space <space id> (or --everywhere).");
  return bare(space);
}

const viewOf = (input: AutopilotOptions, d: Json, space: string, record: Json | null): Json => view({
  d, space, record, cfg: input.cfg, fileWords: heartbeatWords(heartbeatPath(input.home)), heartbeat: heartbeatPath(input.home),
});

/** `autopilot progress "..."`: the Coordinator saves where Autopilot is and its next step. */
export async function progressCommand(input: AutopilotOptions & { args: string[] }): Promise<{ view: Json; text: string }> {
  const text = positional(input.args).join(" ");
  const words = text.includes("\n") ? text.trim() : text.split(/\s+/).filter(Boolean).join(" ");
  if (!words) throw new Error("Say what was done and what's next.");
  const space = await mySpace(input);
  if (space === null) throw new Error("Progress is a space's: run this as its Coordinator, or pass --space.");
  return withState({ root: input.root, now: input.now }, (d) => {
    const record = d.spaces?.[space];
    if (!record) throw new Error("This space has no Autopilot.");
    record.progress = { text: words.slice(0, 4000), at: input.now };
    const v = viewOf(input, d, space, record);
    return { view: v, text: "Progress saved." + (v.on ? "" : " (Autopilot is off here.)") };
  });
}

/** `autopilot complete "evidence"`: a finite goal met and proven; Autopilot turns off, with the
 *  evidence kept. */
export async function completeCommand(input: AutopilotOptions & { args: string[] }): Promise<{ view: Json; text: string }> {
  const evidence = positional(input.args).join(" ").trim();
  if (!evidence) throw new Error("Give the evidence that the goal is met.");
  const space = await mySpace(input);
  if (space === null) throw new Error("A goal is a space's: run this as its Coordinator, or pass --space.");
  return withState({ root: input.root, now: input.now }, (d) => {
    const record = d.spaces?.[space];
    if (!record || !record.on) throw new Error("Autopilot isn't on in this space.");
    Object.assign(record, { on: false, next_run: null, completed: { text: evidence.slice(0, 4000), at: input.now } });
    delete record.pending;
    record.progress = { text: `Goal complete: ${evidence.slice(0, 3900)}`, at: input.now };
    const inflight = record.inflight as Json | undefined;
    delete record.inflight;
    const last = record.last_wake as Json | undefined;
    if (inflight && last && last.at === inflight.at && last.outcome === "Delivered") {
      last.outcome = "Goal complete: Autopilot turned off"; // the wake it came from
      record.wakes[record.wakes.length - 1] = last;
    } else {
      logWake(record, inflight?.reason ?? "complete", "Goal complete: Autopilot turned off", input.now);
    }
    syncState({ d, cfg: input.cfg, now: input.now });
    return { view: viewOf(input, d, space, record), text: "Goal complete: Autopilot is now off in this space. Tell the person, with the evidence." };
  });
}

/** `autopilot check "<schedule>"`: a schedule as Settings would keep it, checked without saving. */

const PER_SPACE = "Autopilot is switched on per space, with the switch in its Coordinator's header: pass --space.";

/** A flag's value, or undefined when it is not there. */
const flag = (args: string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

/** Every space in the window's list on this computer, other machines' too; null when no window
 *  here can say (a VM has none). */
async function windowSpaces(run: RuntimeRunner): Promise<Json[] | null> {
  const listed = await runtimeJson(run, "herdr-app", ["ls"]).catch(() => null);
  if (!listed || !Array.isArray(listed.spaces)) return null;
  return (listed.spaces as Json[]).filter((space) => space?.id);
}

/** (machine, its id there) of a space as this computer names it: "vm/sp1" -> ["vm", "sp1"]. */
function machineOf(space: string | null | undefined): [string | null, string | null] {
  const text = space ?? "";
  const cut = text.indexOf("/");
  return cut >= 0 ? [text.slice(0, cut), text.slice(cut + 1)] : [null, text || null];
}

/** Another machine's view of one of its spaces, named as this computer names it. */
function there(v: Json, machine: string): Json {
  if (v.space && !String(v.space).includes("/")) v.space = `${machine}/${v.space}`;
  v.machine = machine;
  return v;
}

/** A space on another machine: that machine's own collie switches, wakes or shows it, told the
 *  space's name and folder (given, else from the window here). Its view, named as this computer
 *  names it. */
async function forward(input: { args: string[]; sub: string; machine: string; space: string; run: RuntimeRunner }): Promise<Json> {
  const argv = ["autopilot", input.sub, "--space", input.space, "--json"];
  const told: string[] = [];
  if (["on", "off", "run-now"].includes(input.sub)) {
    let name = flag(input.args, "--name");
    let folder = flag(input.args, "--space-folder");
    if (!folder) {
      const known = (await windowSpaces(input.run))?.find((space) => space.id === `${input.machine}/${input.space}`);
      name = known?.name as string | undefined;
      folder = known?.folder as string | undefined;
    }
    if (name) told.push("--name", name);
    if (folder) told.push("--space-folder", folder);
  }
  const text = await input.run("hc", ["exec", "--on", input.machine, "--", "collie", ...argv, ...told]);
  let v: Json | null = null;
  try { v = JSON.parse(text || ""); } catch { v = null; }
  if (!v || typeof v !== "object") throw new Error(`Couldn't reach ${input.machine}: no answer`);
  if (v.error) throw new Error(String(v.error));
  return there(v, input.machine);
}

/** Each other machine's own spaces (`autopilot list --here` there): {machine: its list, or why}. */
async function remoteLists(machines: string[], run: RuntimeRunner): Promise<Record<string, Json>> {
  const out: Record<string, Json> = {};
  for (const machine of machines) {
    try {
      const text = await run("hc", ["exec", "--on", machine, "--", "collie", "autopilot", "list", "--here", "--json"]);
      const d = JSON.parse(text || "{}");
      out[machine] = d && typeof d === "object" && !d.error ? d : { error: String(d?.error ?? "no answer") };
    } catch (error) {
      out[machine] = { error: (error instanceof Error ? error.message : String(error)) || "no answer" };
    }
  }
  return out;
}

const everywhereOf = (input: AutopilotOptions, d: Json): Json => everywhereView({
  d, cfg: input.cfg, fileWords: heartbeatWords(heartbeatPath(input.home)), heartbeat: heartbeatPath(input.home),
});

/** {everywhere, spaces}: each space the window lists, this computer's from its own records (one
 *  it no longer lists left out; every record where no window can say), then each other machine's
 *  as that machine has it (off where it has none; unreachable: why). */
async function listAll(input: AutopilotOptions & { hereOnly: boolean }): Promise<Json> {
  const win = await windowSpaces(input.run);
  // What a space follows is read as it is now: a set a moment ago is already in force.
  const own = { ...input, cfg: readSettings(settingsPath()) };
  const mine = await withState({ root: input.root, now: input.now, write: false }, (d) => {
    const pairs: [string, Json][] = win === null
      ? Object.entries((d.spaces ?? {}) as Record<string, Json>)
      : win.filter((space) => !String(space.id).includes("/") && !space.machine)
        .map((space) => [String(space.id), ((d.spaces ?? {}) as Record<string, Json>)[String(space.id)] ?? { name: space.name, folder: space.folder }]);
    return { everywhere: everywhereOf(own, d), spaces: pairs.map(([space, record]) => viewOf(own, d, space, record)) };
  });
  if (input.hereOnly || !win) return mine;
  const others = new Map<string, { space: string; listed: Json }[]>();
  for (const listed of win) {
    const [machine, space] = machineOf(String(listed.id));
    if (machine && space) others.set(machine, [...(others.get(machine) ?? []), { space, listed }]);
  }
  for (const [machine, out] of Object.entries(await remoteLists([...others.keys()], input.run))) {
    const views = new Map(((out.spaces ?? []) as Json[]).map((v) => [String(v.space), v]));
    for (const { space, listed } of others.get(machine) ?? []) {
      const v = views.get(space) ?? { space, on: false, own: [], trigger: (out.everywhere ?? mine.everywhere).trigger };
      v.name = v.name ?? listed.name;
      v.folder = v.folder ?? listed.folder;
      if (out.error) v.unreachable = out.error;
      mine.spaces.push(there(v, machine));
    }
  }
  return mine;
}

/** `autopilot list`: Everywhere's schedule and events, and each space's Autopilot, on this machine
 *  and every machine the window lists. */
export async function listCommand(input: AutopilotOptions & { args: string[] }): Promise<{ view: Json; text: string }> {
  const out = await listAll({ ...input, hereOnly: input.args.includes("--here") });
  return { view: out, text: [lineOf(out.everywhere, input.home), ...(out.spaces as Json[]).map((v) => lineOf(v, input.home))].join("\n") };
}

/** `autopilot show | heartbeat`: what a space's Autopilot is (or Everywhere's), read without
 *  writing; `heartbeat` also makes Everywhere's file when it is missing, and is Everywhere's own
 *  when no space is named. */
export async function readCommand(input: AutopilotOptions & { args: string[]; sub: "show" | "heartbeat" }): Promise<{ view: Json; text: string }> {
  const space = input.sub === "heartbeat" && flag(input.args, "--space") === undefined ? null : await mySpace(input);
  if (input.sub === "heartbeat") ensureHeartbeat(input.home);
  const own = { ...input, cfg: readSettings(settingsPath()) };
  const out = await withState({ root: input.root, now: input.now, write: false }, (d) => {
    const record = space === null ? null : (((d.spaces as Record<string, Json>)[space] ?? {}) as Json);
    return space === null ? everywhereOf(own, d) : viewOf(own, d, space, record);
  });
  return { view: out, text: lineOf(out, input.home) };
}

/** `autopilot on | off | run-now | set`: a space's switch, a wake now, or what it sets itself. */
export async function switchCommand(input: AutopilotOptions & { args: string[]; sub: "on" | "off" | "run-now" | "set" }): Promise<{ view: Json; text: string }> {
  const { args, sub } = input;
  // What this command writes to the settings file is what its own view and sync then read, and
  // what it reads first is the file as it is now.
  let cfg = readSettings(settingsPath());
  const given = flag(args, "--space");
  const [machine, there] = machineOf(args.includes("--everywhere") ? null : given);
  if (sub === "set") {
    const values = setValues({
      every: flag(args, "--every"), on: flag(args, "--on"), heartbeat: flag(args, "--heartbeat"),
      direction: flag(args, "--direction"), now: input.now,
    });
    // Settings name another machine's space as this computer does ("vm/sp1"): it gets its copy from here.
    writeAutopilot({ path: settingsPath(), space: machine ? (given as string) : await mySpace(input), values });
    cfg = readSettings(settingsPath());
    if (machine) {
      const v = { space: given, machine, own: Object.keys(values).filter((key) => values[key] !== null) };
      return { view: v, text: `Saved for this space; ${machine} follows it once Settings reaches it.` };
    }
  }
  if (machine && there) {
    const v = await forward({ args, sub, machine, space: there, run: input.run });
    return { view: v, text: lineOf(v, input.home) };
  }
  const space = await mySpace(input);
  if (space === null && ["on", "off", "run-now"].includes(sub)) {
    throw new Error(sub === "run-now" ? "Run now wakes one space's Coordinator: pass --space." : PER_SPACE);
  }
  let msg = "";
  const own = { ...input, cfg };
  const out = await withState({ root: input.root, now: input.now, write: true }, async (d) => {
    let record: Json | null = null;
    if (space !== null) {
      record = ((d.spaces as Record<string, Json>)[space] ??= {});
      if (!record.folder) {
        // Told by the machine whose window lists it, else this one's window.
        const toldName = flag(args, "--name");
        const toldFolder = flag(args, "--space-folder");
        if (toldFolder) {
          record.name = toldName ?? null;
          record.folder = folderOf(input.root, toldFolder);
        } else {
          const known = (await windowSpaces(input.run))?.find((listed) => listed.id === space);
          record.name = known?.name ?? null;
          record.folder = known?.folder ? folderOf(input.root, String(known.folder)) : null;
        }
      }
    }
    if (sub === "on") {
      const was = Boolean(record?.on);
      record!.on = true;
      ensureHeartbeat(input.home);
      syncState({ d, cfg, now: input.now });
      msg = `Autopilot is on: ${triggerOf(resolve({ d, a: record, space, cfg, now: input.now }))}.`;
      if (!was) {
        // Switched on: its first wake goes now (queued until its Coordinator is idle), not one
        // interval later, so the person sees it work at once.
        queue(record!, "switched on", input.now);
        const got = await deliver({ ...own, space: space as string, record: record! });
        msg += got === "delivered" ? " Woke its Coordinator." : ` First wake queued: ${record!.pending?.note || "it goes when its Coordinator is idle"}.`;
      }
    } else if (sub === "off") {
      record!.on = false;
      syncState({ d, cfg, now: input.now });
      msg = "Autopilot is off.";
    } else if (sub === "set") {
      syncState({ d, cfg, now: input.now });
      const eff = resolve({ d, a: record, space, cfg, now: input.now });
      const how = eff.every || eff.events.length > 0 ? triggerOf(eff) : "only on Run now";
      msg = space === null
        ? `Autopilot wakes every space that follows Everywhere: ${how}.`
        : `Autopilot wakes this space: ${how}` + (eff.own.length > 0 ? ` (its own ${eff.own.map((key) => OWN_WORDS[key]).join(", ")}).` : " (Everywhere's).");
    } else {
      if (!record!.on) throw new Error("Autopilot is off in this space: turn it on first.");
      syncState({ d, cfg, now: input.now });
      await settle({ ...own, record: record! }); // a wake whose turn has ended never holds this one back
      queue(record!, "run now", input.now);
      const got = await deliver({ ...own, space: space as string, record: record! });
      msg = got === "delivered" ? "Woke its Coordinator." : `Queued: ${record!.pending?.note || "it goes when its Coordinator is idle"}.`;
    }
    return space === null ? everywhereOf(own, d) : viewOf(own, d, space, record);
  });
  return { view: out, text: msg || lineOf(out, input.home) };
}

/** The task folder for a path: a git repo's main checkout, or the folder itself; the path when it
 *  is not a folder. */
function folderOf(root: StoreRoot, folder: string): string {
  try { return locate(root, folder).folder; } catch { return folder; }
}

export function checkCommand(input: { args: string[]; now: number }): { view: Json; text: string } {
  const x = positional(input.args).join(" ").trim();
  const off = ["off", "none", "never", ""].includes(x.toLowerCase());
  const rule = off ? null : ruleOf(x, input.now);
  if (rule === false) parseEvery(x, input.now); // says why
  const v = { every: (rule as Json | null)?.text ?? null, trigger: rule ? triggerOf({ every: rule as never, events: [] }) : "Off" };
  return { view: v, text: v.trigger };
}

export { everywhereView, lineOf };
