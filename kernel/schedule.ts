// Schedules as Settings keeps them: a rule from plain words, strictly, and what sets a thing off,
// for people. Pure: the clock is passed in. (A rule's folder filter comes with the automations.)

import { parseAt } from "./when.ts";

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
export const EVENTS = ["added", "ready", "failed", "needs-you", "stalled"];
export const EVENT_WORDS: Record<string, string> = {
  added: "a task is added", ready: "a task is ready", failed: "a task fails",
  "needs-you": "a task needs the person", stalled: "a task stalls",
};
export const HOW = 'Write times like "weekdays 9:00", "daily 9:00,17:30", "mon,thu 8:15", "every 30 minutes", '
  + '"every 2 hours on weekdays from 8:00 to 18:00", "hourly", "once 2026-11-05 9:00" or "once tomorrow 9:00" (this machine\'s time zone).';

export type Rule =
  | { text: string; kind: "once"; at: string }
  | { text: string; kind: "interval"; minutes: number; days: number[]; from: string; to: string }
  | { text: string; kind: "at"; days: number[]; times: string[] };

const repr = (value: string): string => `'${value.replaceAll("'", "\\'")}'`;

/** The weekdays a few words name: [0..6] from Monday. */
export function parseDays(text: string): number[] {
  const t = text.trim().toLowerCase().replaceAll(" and ", ",");
  if (["", "daily", "day", "days", "every day", "everyday"].includes(t)) return [0, 1, 2, 3, 4, 5, 6];
  if (["weekdays", "weekday", "every weekday"].includes(t)) return [0, 1, 2, 3, 4];
  if (["weekends", "weekend", "every weekend"].includes(t)) return [5, 6];
  const out: number[] = [];
  for (const part of t.replace(/^every\s+/, "").split(/[,\s]+/)) {
    if (!part) continue;
    const hit = DAYS.flatMap((day, index) => (day.startsWith(part) ? [index] : []));
    if (hit.length === 0) throw new Error(`Unknown day ${repr(part)}. ${HOW}`);
    out.push(hit[0]);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/** "9:00" or "18.30" as HH:MM. */
export function parseHhmm(text: string): string {
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(text.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`Unknown time ${repr(text)}. ${HOW}`);
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
}

/** A time rule from a few plain words, strictly: anything it doesn't know is refused. */
export function parseEvery(text: string, now: number): Rule {
  let t = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (t === "hourly" || t === "every hour") t = "every 1 hours";
  const once = /^once (.+)$/.exec(t);
  if (once) {
    // The same words as a task's --at: "once 2026-11-05 9:00", "once tomorrow 9:00", "once fri 8:15".
    const at = new Date(parseAt(once[1], now, HOW));
    const pad = (n: number): string => String(n).padStart(2, "0");
    return { text: text.trim(), kind: "once", at: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}` };
  }
  const interval = /^every (\d+) ?(minutes?|mins?|m|hours?|hrs?|h)(?: on ([a-z ,]+?))?(?: (?:from|between) (\d{1,2}[:.]\d{2}) (?:to|and|-) (\d{1,2}[:.]\d{2}))?(?: on ([a-z ,]+))?$/.exec(t);
  if (interval) {
    const minutes = Number(interval[1]) * (interval[2].startsWith("h") ? 60 : 1);
    if (minutes < 5) throw new Error("At most every 5 minutes.");
    const [from, to] = interval[4] ? [parseHhmm(interval[4]), parseHhmm(interval[5])] : ["00:00", "23:59"];
    return { text: text.trim(), kind: "interval", minutes, days: parseDays(interval[3] || interval[6] || ""), from, to };
  }
  const at = /^(?:(.*?) )?(\d{1,2}[:.]\d{2}(?: ?(?:,|and) ?\d{1,2}[:.]\d{2})*)$/.exec(t.replace(/(^| )at (?=\d)/, "$1").trim());
  if (at) {
    const times = [...new Set(at[2].split(/ ?(?:,|and) ?/).map(parseHhmm))].sort();
    return { text: text.trim(), kind: "at", days: parseDays(at[1] || ""), times };
  }
  throw new Error(HOW);
}

/** A schedule as Settings keeps it (its words; "" or off: none) as a rule; false: not one. */
export function ruleOf(value: unknown, now: number): Rule | null | false {
  if (value === null || (value && typeof value === "object")) return value as Rule | null;
  const t = String(value).trim();
  if (!t || ["off", "none", "never"].includes(t.toLowerCase())) return null;
  try {
    return parseEvery(t, now);
  } catch {
    return false;
  }
}

/** "Every day", "Weekdays", "Weekends", "Mon, Thu". */
export function daysWords(days: number[]): string {
  if (days.join() === [0, 1, 2, 3, 4, 5, 6].join()) return "Every day";
  if (days.join() === [0, 1, 2, 3, 4].join()) return "Weekdays";
  if (days.join() === [5, 6].join()) return "Weekends";
  return days.map((day) => DAYS[day][0].toUpperCase() + DAYS[day].slice(1)).join(", ");
}

/** What sets it off, for people: "Weekdays at 9:00", "When a task is ready", "When a task is
 *  ready in vm-b:/srv/app (nightly build)". */
export function triggerWords(input: { every?: Rule | null; on?: string[]; from?: string | null; match?: string | null }): string {
  const parts: string[] = [];
  const rule = input.every;
  if (rule && rule.kind === "once") {
    const [date, hhmm] = rule.at.split(" ");
    const d = new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)));
    const clock = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false }).replace(/^0/, "") || "0";
    parts.push(`Once, ${d.toLocaleString("en-US", { month: "short" })} ${d.getDate()} at ${clock}`.replace(" at :", " at 0:"));
  } else if (rule && rule.kind === "at") {
    const times = rule.times.map((x) => (x.startsWith("00") ? x.slice(1) : x.replace(/^0/, "")));
    parts.push(`${daysWords(rule.days)} at ${times.length > 1 ? `${times.slice(0, -1).join(", ")} and ${times.at(-1)}` : times[0]}`);
  } else if (rule && rule.kind === "interval") {
    const n = rule.minutes;
    let every = n % 60 === 0 && n > 60 ? `Every ${n / 60} hours` : n === 60 ? "Every hour" : `Every ${n} minutes`;
    if (rule.days.join() !== [0, 1, 2, 3, 4, 5, 6].join()) {
      const words = daysWords(rule.days);
      every += `, ${[0, 1, 2, 3, 4].join() === rule.days.join() || [5, 6].join() === rule.days.join() ? words.toLowerCase() : words}`;
    }
    if (rule.from !== "00:00" || rule.to !== "23:59") {
      every += `, ${rule.from.replace(/^0/, "") || "0"}–${rule.to.replace(/^0/, "") || "0"}`;
    }
    parts.push(every);
  }
  if (input.on?.length) {
    let words = input.on.map((event) => EVENT_WORDS[event]).join(" or ");
    if (input.from) words += ` in ${input.from}`;
    if (input.match) words += ` (${input.match})`;
    parts.push(`${parts.length ? "when " : "When "}${words}`);
  }
  return parts.length > 0 ? parts.join(", ") : "Never";
}
