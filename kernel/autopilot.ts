// What applies of Autopilot in a space, read from its state file and the person's settings: on or
// off, what sets it off, and the one line it steers toward. Pure: the state, the settings and the
// clock are passed in.

import { EVENTS, ruleOf, triggerWords, type Rule } from "./schedule.ts";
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
