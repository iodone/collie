import { describe, expect, test } from "bun:test";
import { clockWords, dayOf, parseAt, parseClock, parseIn, span, startsWords, whenFrom } from "../kernel/when.ts";

// A Saturday, 10:00 on this machine's clock: every expectation below is written against it, so the
// tests say the same thing in any time zone.
const NOW = new Date(2026, 11, 5, 10, 0, 0, 0).getTime();
const at = (y: number, m: number, d: number, h: number, mi: number): number => new Date(y, m - 1, d, h, mi, 0, 0).getTime();

describe("when", () => {
  test("a time of day, in the ways people write it", () => {
    expect(parseClock("9:00")).toEqual([9, 0]);
    expect(parseClock("18.30")).toEqual([18, 30]);
    expect(parseClock("9am")).toEqual([9, 0]);
    expect(parseClock("9:30 pm")).toEqual([21, 30]);
    expect(parseClock("noon")).toEqual([12, 0]);
    expect(parseClock("midnight")).toEqual([0, 0]);
    // A bare number is not a time: it has to say its minutes or its half of the day.
    expect(() => parseClock("9")).toThrow(/Unknown time '9'/);
    expect(() => parseClock("25:00")).toThrow(/Unknown time '25:00'/);
    expect(() => parseClock("13am")).toThrow(/Unknown time '13am'/);
  });

  test("a day word is days ahead of today", () => {
    const now = new Date(NOW);
    expect(dayOf("today", now)).toBe(0);
    expect(dayOf("tonight", now)).toBe(0);
    expect(dayOf("tomorrow", now)).toBe(1);
    expect(dayOf("tmrw", now)).toBe(1);
    expect(dayOf("fri", now)).toBe(6); // Saturday: the next Friday
    expect(dayOf("next sat", now)).toBe(0); // today, when it is that day
    expect(dayOf("nonsense", now)).toBeNull();
  });

  test("--at is a moment: a full date, a day word, or a time", () => {
    expect(parseAt("2030-01-02 09:00", NOW)).toBe(at(2030, 1, 2, 9, 0));
    expect(parseAt("tomorrow 9:00", NOW)).toBe(at(2026, 12, 6, 9, 0));
    expect(parseAt("fri 8:15", NOW)).toBe(at(2026, 12, 11, 8, 15));
    expect(parseAt("today 18:00", NOW)).toBe(at(2026, 12, 5, 18, 0));
    expect(parseAt("18:00", NOW)).toBe(at(2026, 12, 5, 18, 0));
    // A time already past today is tomorrow's.
    expect(parseAt("08:00", NOW)).toBe(at(2026, 12, 6, 8, 0));
    expect(parseAt("at 18:00", NOW)).toBe(at(2026, 12, 5, 18, 0));
  });

  test("--at refuses what it cannot read", () => {
    expect(() => parseAt("", NOW)).toThrow(/Say when\./);
    expect(() => parseAt("2030-01-02", NOW)).toThrow(/Give a time of day too, like "2030-01-02 09:00"\./);
    expect(() => parseAt("today 08:00", NOW)).toThrow(/08:00 today has passed\./);
    expect(() => parseAt("2026-02-30 09:00", NOW)).toThrow(/No such date: 2026-02-30 09:00/);
    expect(() => parseAt("someday 9:00", NOW)).toThrow(/Unknown day 'someday'\./);
    expect(() => parseAt("saturday", NOW)).toThrow(/Give a time of day too, like "saturday 9:00"\./);
  });

  test("--in is a span from now", () => {
    expect(parseIn("6h")).toBe(6 * 3_600_000);
    expect(parseIn("90m")).toBe(90 * 60_000);
    expect(parseIn("1h 30m")).toBe(90 * 60_000);
    expect(parseIn("in 2 days")).toBe(2 * 86_400_000);
    expect(parseIn("2 days and 6 hours")).toBe(2 * 86_400_000 + 6 * 3_600_000);
    expect(() => parseIn("")).toThrow(/Say how long from now\./);
    expect(() => parseIn("6x")).toThrow(/Unknown span '6x'\./);
    expect(() => parseIn("0m")).toThrow(/Unknown span '0m'\./);
  });

  test("whenFrom: one of the two, never both, and never a moment already passed", () => {
    expect(whenFrom({ at: "2030-01-02 09:00", now: NOW })).toBe(at(2030, 1, 2, 9, 0));
    expect(whenFrom({ within: "6h", now: NOW })).toBe(NOW + 6 * 3_600_000);
    expect(() => whenFrom({ at: "2030-01-02 09:00", within: "6h", now: NOW })).toThrow("Give --at or --in, not both.");
    expect(() => whenFrom({ at: "2020-01-02 09:00", now: NOW })).toThrow(/2020-01-02 09:00 has passed\./);
    // A span typed where a time goes is from now; anything else says so.
    expect(whenFrom({ at: "6h", now: NOW })).toBe(NOW + 6 * 3_600_000);
    expect(() => whenFrom({ at: "whenever", now: NOW })).toThrow(/Or a span from now, like "6h" or "in 2 days"\./);
  });

  test("a countdown and a clock phrase read the way people read them", () => {
    expect(span(45 * 60_000)).toBe("45m");
    expect(span(6 * 3_600_000)).toBe("6h");
    expect(span(6 * 3_600_000 + 30 * 60_000)).toBe("6h 30m");
    expect(span(2 * 86_400_000)).toBe("2d");
    expect(clockWords(at(2026, 12, 5, 18, 0), NOW)).toBe("Today 18:00");
    expect(clockWords(at(2026, 12, 6, 9, 0), NOW)).toBe("Tomorrow 9:00");
    expect(clockWords(at(2026, 12, 11, 8, 15), NOW)).toBe("Fri 8:15");
    expect(clockWords(at(2026, 12, 24, 9, 5), NOW)).toBe("Dec 24 9:05");
    expect(startsWords(at(2026, 12, 5, 18, 0), NOW)).toBe("Starts Today 18:00 (in 8h)");
    expect(startsWords(NOW - 1, NOW)).toBe("Starts now");
  });
});
