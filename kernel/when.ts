// When: a one-off time in plain words (--at), a span from now (--in), and how people read them.
// Times are this machine's time zone. Pure: `now` is passed in.

export const AT_HOW = 'Write a time like "2026-11-06 09:00", "tomorrow 9:00", "fri 8:15", "today 18:00" or "18:00" '
  + "(this machine's time zone).";
export const IN_HOW = 'Write a span like "6h", "90m", "2 days", "6 hours" or "1h 30m".';

const UNITS: Record<string, number> = {
  m: 1, min: 1, mins: 1, minute: 1, minutes: 1, h: 60, hr: 60, hrs: 60, hour: 60, hours: 60,
  d: 1440, day: 1440, days: 1440, w: 10080, wk: 10080, week: 10080, weeks: 10080,
};
const NAMES = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A value the way the vendored command writes it in a refusal: '9x', or "it's" when it holds a quote. */
export const repr = (value: string): string => {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const body = value.replace(/\\/g, "\\\\").replaceAll(quote, `\\${quote}`);
  return `${quote}${body}${quote}`;
};

const squash = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, " ");

/** "9:00", "18.30", "9am", "9:30 pm", "noon", "midnight" -> [hour, minute]. */
export function parseClock(text: string, how = AT_HOW): [number, number] {
  const t = text.trim().toLowerCase();
  if (t === "noon" || t === "midday") return [12, 0];
  if (t === "midnight") return [0, 0];
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/.exec(t);
  if (!m || (m[2] === undefined && m[3] === undefined)) throw new Error(`Unknown time ${repr(text.trim())}. ${how}`);
  let hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  const ap = (m[3] ?? "").replaceAll(".", "");
  if (ap) {
    if (hour < 1 || hour > 12) throw new Error(`Unknown time ${repr(text.trim())}. ${how}`);
    hour = (hour % 12) + (ap === "pm" ? 12 : 0);
  }
  if (hour > 23 || minute > 59) throw new Error(`Unknown time ${repr(text.trim())}. ${how}`);
  return [hour, minute];
}

/** Days ahead of today for a day word ("today" 0, "tomorrow" 1, "fri" the next Friday's, today's
 *  when it is Friday), or null for a word that isn't a day. */
export function dayOf(word: string | null | undefined, now: Date): number | null {
  const w = squash(String(word ?? "")).replace(/^(next|this) /, "");
  if (w === "today" || w === "tonight") return 0;
  if (w === "tomorrow" || w === "tmrw" || w === "tmr") return 1;
  const hit = NAMES.flatMap((name, index) =>
    ((w.length >= 2 && name.startsWith(w)) || [name.slice(0, 3), `${name.slice(0, 3)}s`, name.slice(0, 4)].includes(w) ? [index] : []));
  if (hit.length === 0) return null;
  return (((hit[0] - ((now.getDay() + 6) % 7)) % 7) + 7) % 7;
}

/** A moment from plain words, strictly (anything else is refused with `how`), as ms:
 *  "2026-11-06 09:00", "tomorrow 9:00", "fri 8:15" (the next Friday, today if still to come),
 *  "today 18:00", "18:00" (today, else tomorrow). It may be in the past only for a full date. */
export function parseAt(text: string | null | undefined, nowMs: number, how = AT_HOW): number {
  let t = squash(String(text ?? ""));
  t = t.replace(/(^| )at (?=\d|noon|midnight)/, "$1").trim().replaceAll(",", " ").trim().replace(/\s+/g, " ");
  if (!t) throw new Error(`Say when. ${how}`);
  const now = new Date(nowMs);

  const dated = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ t](.+))?$/.exec(t);
  if (dated) {
    const [, year, month, day, clock] = dated;
    if (!clock) {
      throw new Error(`Give a time of day too, like "${year}-${String(Number(month)).padStart(2, "0")}-${String(Number(day)).padStart(2, "0")} 09:00".`);
    }
    const [hour, minute] = parseClock(clock, how);
    const at = new Date(Number(year), Number(month) - 1, Number(day), hour, minute, 0, 0);
    // A date that does not exist (Feb 30) is refused, as the vendored command refuses it.
    if (at.getFullYear() !== Number(year) || at.getMonth() !== Number(month) - 1 || at.getDate() !== Number(day)) {
      throw new Error(`No such date: ${String(text).trim()}`);
    }
    return at.getTime();
  }

  const worded = /^(?:((?:next |this )?[a-z]+) )?(.+)$/.exec(t)!;
  const dayWord = worded[1];
  const clock = worded[2];
  if (dayWord === undefined && dayOf(t, now) !== null) throw new Error(`Give a time of day too, like "${t} 9:00". ${how}`);
  const ahead = dayWord ? dayOf(dayWord, now) : null;
  if (dayWord && ahead === null) throw new Error(`Unknown day ${repr(dayWord)}. ${how}`);
  const [hour, minute] = parseClock(clock, how);
  const base = new Date(nowMs);
  base.setHours(hour, minute, 0, 0);
  if (!dayWord) return base.getTime() > nowMs ? base.getTime() : base.getTime() + 86_400_000;
  let at = base.getTime() + ahead! * 86_400_000;
  if ((dayWord === "today" || dayWord === "tonight") && at <= nowMs) throw new Error(`${clock} today has passed. ${how}`);
  if (at <= nowMs) at += 7 * 86_400_000;
  return at;
}

/** A span from now in plain words, strictly: "6h", "90m", "2 days", "6 hours", "1h 30m",
 *  "in 6 hours" -> ms. */
export function parseIn(text: string | null | undefined, how = IN_HOW): number {
  let t = squash(String(text ?? ""));
  t = t.replace(/^in /, "").replaceAll(" and ", " ").replaceAll(",", " ").trim();
  if (!t) throw new Error(`Say how long from now. ${how}`);
  let total = 0;
  let pos = 0;
  for (const m of t.matchAll(/\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*/g)) {
    if (m.index !== pos || !(m[2] in UNITS)) throw new Error(`Unknown span ${repr(String(text).trim())}. ${how}`);
    total += Number(m[1]) * UNITS[m[2]];
    pos = m.index + m[0].length;
  }
  if (pos !== t.length || total <= 0) throw new Error(`Unknown span ${repr(String(text).trim())}. ${how}`);
  return Math.round(total * 60_000);
}

/** --at / --in to a moment (ms). Refuses both at once and a moment already passed. */
export function whenFrom(input: { at?: string; within?: string; now: number }): number {
  const { at, within, now } = input;
  if (at !== undefined && within !== undefined) throw new Error("Give --at or --in, not both.");
  if (within !== undefined) return now + parseIn(within);
  try {
    const ms = parseAt(at, now);
    if (ms <= now) throw new Error(`${String(at).trim()} has passed. ${AT_HOW}`);
    return ms;
  } catch (error) {
    // A span typed where a time goes ("6h", "in 6 hours": the web's Other time… field) is from now.
    try {
      return now + parseIn(at);
    } catch {
      throw new Error(`${(error as Error).message} Or a span from now, like "6h" or "in 2 days".`);
    }
  }
}

/** "45m", "6h", "6h 30m", "2d" (rounded as people read a countdown). */
export function span(ms: number): string {
  const m = Math.max(0, Math.ceil(ms / 60_000));
  if (m < 60) return `${Math.max(1, m)}m`;
  if (m < 24 * 60) {
    const h = Math.floor(m / 60);
    const r = m % 60;
    return `${h}h` + (r && h < 10 ? ` ${r}m` : "");
  }
  return `${Math.round(m / 1440)}d`;
}

/** "Today 18:00", "Tomorrow 9:00", "Fri 09:00", "Nov 20 09:00". */
export function clockWords(ms: number, nowMs: number): string {
  const d = new Date(ms);
  const n = new Date(nowMs);
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  const days = Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())) / 86_400_000);
  if (days === 0) return `Today ${hm}`;
  if (days === 1) return `Tomorrow ${hm}`;
  if (days > 1 && days < 7) return `${WEEKDAYS[d.getDay()]} ${hm}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`;
}

/** A scheduled task's why: "Starts Fri 9:00 (in 6h)", or "Starts now" once due. */
export function startsWords(ms: number, nowMs: number): string {
  if (ms <= nowMs) return "Starts now";
  return `Starts ${clockWords(ms, nowMs)} (in ${span(ms - nowMs)})`;
}
