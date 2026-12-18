// What applies of Autopilot in a space, read from its state file and the person's settings: on or
// off, what sets it off, and the one line it steers toward. Pure: the state, the settings and the
// clock are passed in.

import { nextRun, parseOn } from "./automations.ts";
import { EVENTS, parseEvery, ruleOf, triggerWords, type Rule } from "./schedule.ts";
import { bare } from "./settings.ts";

export type Json = Record<string, any>;

export const DIRECTION_MAX = 300; // a Direction's one line
export const DEFAULT_EVERY = "every 60 minutes";

/** A Direction as one line: "" when it isn't text. */
export const oneLine = (words: unknown): string =>
  (typeof words === "string" ? words.split(/\s+/).filter(Boolean).join(" ").slice(0, DIRECTION_MAX) : "");

/** (Everywhere's, the space's own) Autopilot in a settings file: {every, events, heartbeat,
 *  direction}, each only when set. A space is found by its id on this machine. */
export function autopilotLayers(d: Json, space?: string | null): [Json, Json] {
  const part = (layer: unknown): Json => {
    const autopilot = layer && typeof layer === "object" ? (layer as Json).autopilot : null;
    if (!autopilot || typeof autopilot !== "object") return {};
    return Object.fromEntries(Object.entries(autopilot as Json)
      .filter(([key, value]) => ["every", "events", "heartbeat", "direction"].includes(key) && value !== null && value !== undefined));
  };
  const spaces = d.spaces && typeof d.spaces === "object" ? d.spaces : {};
  return [part(d.everywhere), part(space ? spaces[bare(space)] : null)];
}

export const everywhereDefault = (now: number): { every: Rule; events: string[] } => ({ every: ruleOf(DEFAULT_EVERY, now) as Rule, events: [] });

/** One setting for every space: what a space held of its own (version 1's schedule and events, a
 *  switch on Everywhere) no longer applies, and goes. */
export function migrate(d: Json): void {
  for (const space of Object.values(d.spaces ?? {})) {
    if (space && typeof space === "object") {
      delete (space as Json).every;
      delete (space as Json).events;
    }
  }
  if (d.everywhere && typeof d.everywhere === "object") delete d.everywhere.on;
  d.version = 2;
}

export type Effective = { on: boolean; every: Rule | null; events: string[]; own: string[] };

/** What applies in a space (its record `a` and id; null: Everywhere's own): its own on/off (off
 *  until switched on); the schedule and events it sets in the settings, else Everywhere's there,
 *  else Everywhere's from before (.autopilot.json), else the defaults. own: the fields the space
 *  sets itself. */
export function resolve(input: { d: Json; a?: Json | null; space?: string | null; cfg: Json; now: number }): Effective {
  const { d, cfg, now } = input;
  const stored = d.everywhere && typeof d.everywhere === "object" ? d.everywhere : {};
  const e: Json = { ...everywhereDefault(now) };
  for (const key of ["every", "events"]) if (key in stored) e[key] = stored[key];
  const [every, mine] = autopilotLayers(cfg, input.space);
  const own: string[] = [];
  for (const [layer, isOwn] of [[every, false], [mine, true]] as [Json, boolean][]) {
    if ("every" in layer && ruleOf(layer.every, now) !== false) {
      e.every = ruleOf(layer.every, now);
      if (isOwn) own.push("every");
    }
    if (Array.isArray(layer.events)) {
      e.events = layer.events;
      if (isOwn) own.push("events");
    }
  }
  if (typeof mine.heartbeat === "string") own.push("heartbeat");
  if (oneLine(mine.direction)) own.push("direction");
  const events = Array.isArray(e.events) ? e.events : [];
  return { on: Boolean(input.a?.on), every: (e.every ?? null) as Rule | null, events: EVENTS.filter((event) => events.includes(event)), own };
}

/** What sets it off, for people. */
/** set's --every, --on, --heartbeat and --direction as Settings keeps them; "default" unsets one
 *  at that level, so it follows the level above again. */
export function setValues(input: { every?: string; on?: string; heartbeat?: string; direction?: string; now: number }): Json {
  const out: Json = {};
  const dflt = (x: string): boolean => x.trim().toLowerCase() === "default";
  if (input.every !== undefined) {
    const x = input.every.trim();
    out.every = dflt(x) ? null
      : (!x || ["off", "none", "never"].includes(x.toLowerCase()) ? "" : (parseEvery(x, input.now) as Json).text);
  }
  if (input.on !== undefined) out.events = dflt(input.on) ? null : parseOn(input.on);
  if (input.heartbeat !== undefined) out.heartbeat = dflt(input.heartbeat) ? null : input.heartbeat.slice(0, HEARTBEAT_MAX);
  if (input.direction !== undefined) {
    out.direction = dflt(input.direction) || !oneLine(input.direction) ? null : oneLine(input.direction);
  }
  if (Object.keys(out).length === 0) {
    throw new Error('Give --every, --on, --heartbeat or --direction ("default": follow Everywhere\'s again).');
  }
  return out;
}

export const triggerOf = (eff: Effective): string =>
  eff.every || eff.events.length > 0 ? triggerWords({ every: eff.every, on: eff.events }) : "Only Run now";

/** The one line a space steers toward: its own, else Everywhere's; "" when none is set. */
export function directionOf(space: string | null | undefined, cfg: Json): string {
  const [every, own] = autopilotLayers(cfg, space);
  for (const layer of [own, every]) {
    const direction = oneLine(layer.direction);
    if (direction) return direction;
  }
  return "";
}

// ---- a space's record: what applies, what it was told, and how the screens read it -----------

import { OLD_STARTERS, STARTER } from "./autopilot-text.ts";

export const PENDING_MAX_MS = 6 * 3_600_000; // a wake that found no Coordinator this long: missed
export const TURN_MAX_MS = 3_600_000; // a wake's turn not seen ending this long: closed anyway
export const IDLE_AFTER_MS = 120_000; // a wake this old whose Coordinator sits idle: its turn ended
export const HEARTBEAT_MAX = 8000; // characters of the heartbeat in a wake (the rest: read the file)
export const OWN_WORDS: Record<string, string> = { every: "schedule", events: "events", heartbeat: "heartbeat", direction: "direction" };
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** A moment as the command says it: "Tue 22:13"; null for none. */
export const when = (ms: number | null | undefined): string | null => {
  if (!ms) return null;
  const at = new Date(ms);
  return `${WEEKDAYS[at.getDay()]} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
};

/** A heartbeat's words, an earlier version's starter (never edited) as today's. */
export const current = (words: string): string =>
  OLD_STARTERS.some((old) => old.trim() === words.trim()) ? STARTER : words;

/** A heartbeat nobody wrote: empty (the starter is a real one). */
export const blank = (words: string): boolean => !current(words).trim();

/** (words, where) of the heartbeat a space works from: its own in the settings ("space"), else
 *  Everywhere's there ("everywhere"), else Everywhere's file ("file"; the starter while there is none). */
export function heartbeatOf(input: { cfg: Json; space?: string | null; fileWords: string | null }): [string, string] {
  const [every, own] = autopilotLayers(input.cfg, input.space);
  for (const [layer, where] of [[own, "space"], [every, "everywhere"]] as [Json, string][]) {
    if (typeof layer.heartbeat === "string") return [current(layer.heartbeat), where];
  }
  return [input.fileWords === null ? STARTER : current(input.fileWords), "file"];
}

/** Acts on what changed in what applies to each space (its switch, or its schedule and events,
 *  its own or Everywhere's): turned on (a fresh start: next wake, events from now on), off
 *  (nothing waits), a new schedule or events. */
export function syncState(input: { d: Json; cfg: Json; now: number }): void {
  const { d, cfg, now } = input;
  for (const [space, record] of Object.entries(d.spaces ?? {}) as [string, Json][]) {
    const eff = resolve({ d, a: record, space, cfg, now });
    const sig = { on: eff.on, every: eff.every?.text ?? null, events: eff.events };
    const was = record.applied as Json | undefined;
    record.applied = sig;
    if (was === undefined || was === null) {
      if (sig.on && !record.next_run) record.next_run = nextRun(eff.every, now);
      continue;
    }
    if (sig.on && !was.on) {
      delete record.completed;
      delete record.seen;
      record.next_run = nextRun(eff.every, now);
    } else if (!sig.on && was.on) {
      delete record.pending;
      delete record.inflight;
      record.next_run = null;
    } else if (sig.on && sig.every !== (was.every ?? null)) {
      record.next_run = nextRun(eff.every, now);
    }
    if (JSON.stringify(sig.events) !== JSON.stringify(was.events ?? [])) delete record.seen;
  }
}

/** One wake at a time: a second reason joins the one waiting. */
export function queue(record: Json, reason: string, now: number): void {
  const pending = record.pending as Json | undefined;
  if (pending) {
    if (!pending.reasons.includes(reason)) pending.reasons = [...pending.reasons, reason].slice(0, 6);
  } else {
    record.pending = { reasons: [reason], at: now };
  }
}

export function logWake(record: Json, reason: string, outcome: string, at: number): void {
  const wake = { at, reason, outcome };
  record.last_wake = wake;
  record.wakes = [...(record.wakes ?? []).slice(-9), wake];
}

/** A space as the screens read it: its switch, the schedule, events and heartbeat that apply
 *  there, and the rest of its record. */
export function view(input: { d: Json; space: string; record?: Json | null; cfg: Json; fileWords: string | null; heartbeat: string }): Json {
  const record = input.record ?? {};
  const eff = resolve({ d: input.d, a: record, space: input.space, cfg: input.cfg, now: 0 });
  const [words, where] = heartbeatOf({ cfg: input.cfg, space: input.space, fileWords: input.fileWords });
  const v: Json = {};
  for (const key of ["name", "folder", "next_run", "pending", "inflight", "last_wake", "wakes", "progress", "completed"]) v[key] = record[key] ?? null;
  Object.assign(v, {
    space: input.space, on: eff.on, every: eff.every?.text ?? null, events: eff.events, own: eff.own,
    heartbeat: input.heartbeat, heartbeat_text: words, heartbeat_from: where, blank: blank(words),
    trigger: triggerOf(eff), direction: directionOf(input.space, input.cfg),
  });
  return v;
}

export function everywhereView(input: { d: Json; cfg: Json; fileWords: string | null; heartbeat: string }): Json {
  const eff = resolve({ d: input.d, a: null, space: null, cfg: input.cfg, now: 0 });
  const [words, where] = heartbeatOf({ cfg: input.cfg, space: null, fileWords: input.fileWords });
  return {
    everywhere: true, space: null, every: eff.every?.text ?? null, events: eff.events,
    heartbeat: input.heartbeat, heartbeat_text: words, heartbeat_from: where, blank: blank(words), trigger: triggerOf(eff),
  };
}

/** A space as the screens call it: never "~"; a home folder anywhere is "Home". */
export function shownName(v: Json, home: string): string {
  let name = v.name;
  if (!name || name === "~") {
    const folder = String(v.folder ?? "").replace(/\/+$/, "");
    name = !folder || folder === home.replace(/\/+$/, "") || /^\/(home|Users)\/[^/]+$|^\/root$/.test(folder)
      ? "Home" : folder.split("/").filter(Boolean).at(-1) ?? "";
  }
  return v.machine ? `${name} on ${v.machine}` : name;
}

/** One line for a person. */
export function lineOf(v: Json, home: string): string {
  if (v.everywhere) return `Everywhere: ${v.trigger}` + (v.blank ? ", no heartbeat yet" : "");
  if (v.unreachable) return `${shownName(v, home)}: can't tell, ${v.machine} didn't answer`;
  const state = v.on ? "on" : "off";
  const next = v.on && v.next_run ? `, next ${when(v.next_run)}` : "";
  const last = v.last_wake ? `; last ${when(v.last_wake.at)} (${v.last_wake.reason}): ${v.last_wake.outcome}` : "";
  const own = v.own?.length ? `; its own ${v.own.map((key: string) => OWN_WORDS[key]).join(", ")}` : "";
  return `${shownName(v, home)}: Autopilot ${state} (${v.trigger}${next})${own}${last}`;
}
