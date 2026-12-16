// Automations: a folder's saved task and a trigger that adds it again, each time with a fresh
// agent — times (this machine's time zone), task events, or both. Pure: the records and the clock
// are passed in; what fires them is the flow's work.

import { DAYS, EVENTS, triggerWords, type Rule } from "./schedule.ts";
import { quoted } from "./format.ts";

export type Json = Record<string, any>;

export const STALL_MS = 30 * 60_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The events a --on names, in the order they are listed; anything else is refused. */
export function parseOn(text: string | null | undefined): string[] {
  const events = String(text ?? "").split(/[,\s]+/).map((event) => event.trim().toLowerCase()).filter(Boolean);
  const bad = events.find((event) => !EVENTS.includes(event));
  if (bad) throw new Error(`Unknown event ${quoted(bad)}; events are ${EVENTS.join(", ")}.`);
  return [...new Set(events)].sort((a, b) => EVENTS.indexOf(a) - EVENTS.indexOf(b));
}

/** How a --from source is written: "vm-b:/path" (another machine's) or a folder here. */
export const fromText = (source: Json): string => (source.machine ? `${source.machine}:${source.folder}` : source.folder);

/** An automation's ref: FOLD-A1. */
export const autoRef = (prefix: string, automation: Json): string => `${prefix}-A${automation.id}`;

/** The automation a ref names ("A1", "1", "FOLD-A1"), or a refusal. */
export function findAuto(input: { prefix: string; folder: string; automations: Json[] }, ref: string): Json {
  const r = String(ref).trim();
  const m = /^(?:([A-Za-z]+[0-9]*)-)?[Aa]?([0-9]+)$/.exec(r);
  if (!m) throw new Error(`${quoted(ref)} isn't an automation id; use one like ${input.prefix}-A1.`);
  if (m[1] && m[1].toUpperCase() !== input.prefix) {
    throw new Error(`${r} isn't an automation in ${input.folder} (its are ${input.prefix}-A<n>).`);
  }
  const found = input.automations.find((automation) => automation.id === Number(m[2]));
  if (!found) throw new Error(`No automation ${input.prefix}-A${m[2]} in ${input.folder}.`);
  return found;
}

/** An automation as the panel and the CLI show it. */
export function autoView(input: { prefix: string; folder: string; automation: Json; enabled: boolean }): Json {
  const { automation: a } = input;
  const view: Json = {};
  for (const key of ["id", "title", "prompt", "mode", "agent", "on", "match", "space", "paused", "next_run", "last_run", "last_task", "last_error", "runs", "created"]) {
    view[key] = a[key] ?? null;
  }
  view.ref = autoRef(input.prefix, a);
  view.from = a.from ? fromText(a.from) : null;
  view.folder = input.folder;
  view.machine = null; // the local list names no machine; a list across machines says whose each one is
  view.prefix = input.prefix;
  view.every = a.every?.text ?? null;
  view.trigger = triggerWords({ every: a.every ?? null, on: a.on ?? undefined, from: a.from ? fromText(a.from) : null, match: a.match ?? null });
  view.enabled = input.enabled;
  return view;
}

/** One line for a person: its ref, title, what sets it off and where it stands. */
export function autoLine(view: Json): string {
  const state = view.paused ? "paused" : !view.enabled ? "off in Settings"
    : view.next_run ? `next ${WEEKDAYS[new Date(view.next_run).getDay()]} ${String(new Date(view.next_run).getHours()).padStart(2, "0")}:${String(new Date(view.next_run).getMinutes()).padStart(2, "0")}`
      : "on events";
  const error = view.last_error ? `  ! ${view.last_error.message}` : "";
  return `${String(view.ref).padEnd(9)} ${view.title}  (${view.trigger}; ${state})${error}`;
}

/** fnmatch, as Python's on this machine: case-insensitive on macOS. */
export function fnmatch(name: string, pattern: string): boolean {
  const norm = (value: string): string => (process.platform === "darwin" ? value.toLowerCase() : value);
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end < 0) { re += "\\["; continue; }
      let body = pattern.slice(i + 1, end);
      if (body.startsWith("!")) body = `^${body.slice(1)}`;
      re += `[${body.replace(/\\/g, "\\\\")}]`;
      i = end;
    } else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "s").test(norm(name));
}

/** Whether a task is one this automation wants: --match's words in its title, or its branch. */
export function matches(automation: Json, task: Json): boolean {
  const m = String(automation.match ?? "").trim();
  if (!m) return true;
  if (m.toLowerCase().startsWith("branch:")) return fnmatch(String(task.branch ?? ""), m.split(":", 2)[1].trim());
  const title = String(task.title).toLowerCase();
  return m.toLowerCase().split(/\s+/).every((word) => title.includes(word));
}

/** What set a run off, for its brief: the task's ref, title and machine. */
export function eventBrief(event: string, facts: { ref: string; title: string }, source?: Json | null): string {
  const where = source?.machine ? `folder ${source.folder} on machine ${source.machine}`
    : source ? `folder ${source.folder} on this machine` : "this folder";
  const words = ({ added: "was added", ready: "is ready", failed: "failed", "needs-you": "needs the person", stalled: "stalled" } as Record<string, string>)[event];
  return `Set off by: task ${facts.ref} (${String(facts.title).split(/\s+/).filter(Boolean).join(" ")}) ${words}, in ${where}.`;
}

const atLocal = (date: Date, hhmm: string): number => {
  const [h, mi] = hhmm.split(":").map(Number);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), h, mi).getTime();
};

/** The rule's first time after `after` (ms), or null. */
export function nextRun(rule: Rule | null | undefined, after: number): number | null {
  if (!rule) return null;
  if (rule.kind === "once") {
    const [date, hhmm] = rule.at.split(" ");
    const [y, m, d] = date.split("-").map(Number);
    const at = atLocal(new Date(y, m - 1, d), hhmm);
    return at > after ? at : null;
  }
  const start = new Date(after);
  for (let i = 0; i < 9; i++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    if (!rule.days.includes((day.getDay() + 6) % 7)) continue;
    const times: number[] = [];
    if (rule.kind === "at") {
      for (const hhmm of rule.times) times.push(atLocal(day, hhmm));
    } else {
      const first = atLocal(day, rule.from);
      const last = atLocal(day, rule.to);
      for (let at = first; at <= last; at += rule.minutes * 60_000) times.push(at);
    }
    for (const at of times) if (at > after) return at;
  }
  return null;
}

/** What happened to these tasks since the last look: [(event, facts)]. `seen` is the record of
 *  how each task was, updated in place. The first look only records. */
export function diffEvents(facts: Json[], seen: Json, now: number): [string, Json][] {
  const first = !("_init" in seen);
  seen._init = true;
  const out: [string, Json][] = [];
  for (const f of facts) {
    const key = String(f.id);
    const prev = seen[key] as Json | undefined;
    const status = f.status;
    const needs = f.needs;
    const cur: Json = {
      state: f.state, status, needs, attention: f.attention ?? null,
      quiet: prev?.quiet ?? null, stalled: prev?.stalled ?? null,
    };
    // Quiet since: a running task whose agents aren't working.
    cur.quiet = status === "working" || f.state !== "running" ? null : (cur.quiet || now);
    if (prev === undefined) {
      if (!first && !f.automation && f.state !== "done") out.push(["added", f]);
      // New since the last look and already on: what it went through meanwhile (an answer
      // missed while this side or the other was down).
      if (!first && f.state === "ready") out.push(["ready", f]);
    } else {
      if (f.state === "ready" && prev.state !== "ready") out.push(["ready", f]);
      if (f.attention && f.attention !== prev.attention) out.push(["failed", f]);
      // Needs you: its agent asks something, or waits for a reply (the status people see).
      if (["asks", "reply"].includes(needs) && !["asks", "reply"].includes(prev.needs)) out.push(["needs-you", f]);
      const stalled = f.state === "running"
        && ((status === "stopped" && !f.starting) || (cur.quiet && now - cur.quiet >= STALL_MS));
      if (stalled && !prev.stalled) out.push(["stalled", f]);
      cur.stalled = Boolean(stalled);
    }
    seen[key] = cur;
  }
  return out;
}

export { DAYS };
