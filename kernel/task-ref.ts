// A task id as people and agents write it. Pure.

import { quoted } from "./format.ts";

/** "HAT-1", "hat-1", "#1", "1" or a label key "<slug>#1" -> (prefix or null, number). */
export function parseRef(ref: string): { prefix: string | null; number: number } {
  let text = String(ref).trim();
  if (text.slice(1).includes("#")) text = text.slice(text.lastIndexOf("#") + 1);
  text = text.replace(/^#+/, "");
  const match = /^([A-Za-z]+[0-9]*)-([0-9]+)$/.exec(text);
  if (match) return { prefix: match[1].toUpperCase(), number: Number(match[2]) };
  if (/^[0-9]+$/.test(text)) return { prefix: null, number: Number(text) };
  throw new Error(`${quoted(String(ref))} isn't a task id; use one like HAT-4 or 4.`);
}
