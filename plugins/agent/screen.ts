// A terminal's screen as herdr-core repaints it for a watcher: enough of it to tell whether the
// person is typing into an agent's input line. Pure: the repaint is passed in.

export type Row = Map<number, [string, boolean]>;

// What a repaint uses: text, line ends, cursor moves, clears and SGR's dim.
const ESCAPES = /\x1b(?:\[([0-9;:?<=>!]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\|[()*+][0-9A-Za-z]|.)|[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]|[\r\n]|[^\x1b\x00-\x1f\x7f]+/gs;
const PROMPT = /^\s*[❯›>]\s/; // Claude Code's input line, Codex's
const RULE = /^\s*[─━]{8,}/; // Claude Code's box edge

/** A repaint's rows: {row: {col: [char, dim]}}. */
export function screenRows(raw: string): Map<number, Row> {
  let rows = new Map<number, Row>();
  let row = 0;
  let col = 0;
  let dim = false;
  for (const match of raw.matchAll(ESCAPES)) {
    const whole = match[0];
    const params = match[1];
    const op = match[2];
    if (whole[0] === "\x1b") {
      if (op === "m") {
        const parts = (params || "0").replaceAll(":", ";").split(";");
        let i = 0;
        while (i < parts.length) {
          if (["38", "48", "58"].includes(parts[i])) { // a color: 38;5;n or 38;2;r;g;b
            i += parts[i + 1] === "5" ? 3 : 5;
            continue;
          }
          if (parts[i] === "2") dim = true;
          else if (["", "0", "22"].includes(parts[i])) dim = false;
          i += 1;
        }
      } else if ((op === "H" || op === "f") && !(params ?? "").startsWith("?")) {
        const parts = (params ?? "").split(";");
        row = Number(parts[0] || 1) - 1;
        col = (parts.length > 1 && parts[1] ? Number(parts[1]) : 1) - 1;
      } else if (op === "G") {
        col = Number(params || 1) - 1;
      } else if (op === "J" && (params === "2" || params === "3")) {
        rows = new Map();
      }
    } else if (whole === "\r") {
      col = 0;
    } else if (whole === "\n") {
      row += 1;
      col = 0;
    } else if (whole[0] >= " ") {
      const line = rows.get(row) ?? new Map<number, [string, boolean]>();
      rows.set(row, line);
      for (const char of whole) {
        line.set(col, [char, dim]);
        col += 1;
      }
    }
  }
  return rows;
}

/** What the person typed in an agent CLI's input line on this screen: the bottom-most prompt line
 *  and the lines under it, without the CLI's dim placeholder or suggestion. "" when it's empty or
 *  there's none. */
export function typedInput(raw: string): string {
  const rows = screenRows(raw);
  const text = new Map<number, string>();
  for (const [index, line] of rows) {
    text.set(index, [...line.entries()].sort((a, b) => a[0] - b[0]).map(([, [char]]) => char).join("").replaceAll("\xa0", " "));
  }
  const marks = [...rows.keys()].sort((a, b) => a - b).filter((index) => PROMPT.test(text.get(index) ?? ""));
  if (marks.length === 0) return "";
  const top = marks.at(-1)!;
  const out: string[] = [];
  const last = Math.max(...rows.keys());
  for (let index = top; index <= last; index++) {
    const line = text.get(index) ?? "";
    if (index !== top && (RULE.test(line) || !line.trim())) break;
    let cells = [...(rows.get(index) ?? new Map()).entries()].sort((a, b) => a[0] - b[0]);
    if (index === top) cells = cells.slice(PROMPT.exec(line)![0].length);
    out.push(cells.filter(([, [, isDim]]) => !isDim).map(([, [char]]) => char).join(""));
  }
  return out.join("\n").trim();
}

import { LABELS } from "../../kernel/labels.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";

const TYPING_KEEP_MS = 5 * 60_000; // unsent words untouched this long hold nothing any more

/** Its screen as herdr-core repaints it for a watcher (`hc attach --observe`: never types or
 *  resizes), colors and all; "" when it can't be read. */
export async function screenRaw(run: RuntimeRunner, address: string): Promise<string> {
  const child = Bun.spawn(["hc", "attach", "--observe", address], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "HC_TERMINAL_ID")),
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let out = "";
  const started = Date.now();
  let last = 0;
  try {
    while (Date.now() - started < 3000) {
      const ready = await Promise.race([
        reader.read().then((chunk) => ({ chunk })),
        Bun.sleep(150).then(() => ({ chunk: null })),
      ]);
      if (ready.chunk) {
        if (ready.chunk.done) break;
        out += decoder.decode(ready.chunk.value, { stream: true });
        last = Date.now();
      } else if (last && Date.now() - last > 250) {
        break; // the repaint is all there
      }
    }
  } catch { /* the terminal went away */ }
  try { child.kill(); } catch { /* already gone */ }
  return out;
}

/** How a terminal's screen is read; the default watches it with `hc attach --observe`. */
export type ScreenReader = (address: string) => Promise<string>;

/** Why the person is writing to this agent now, else null: "chat" (its chat box holds unsent
 *  words) or "input" (its CLI's input line holds text they typed). */
export async function typing(input: {
  run: RuntimeRunner; address: string; terminal?: Json | null; now: number; screen?: ScreenReader;
}): Promise<"chat" | "input" | null> {
  const terminal = input.terminal ?? JSON.parse(await input.run("hc", ["get", input.address, "--json"]).catch(() => "null") || "null");
  if (!terminal || terminal.state !== "live") return null;
  const at = Number(terminal.labels?.[LABELS.typing] || 0);
  if (at && input.now - at < TYPING_KEEP_MS) return "chat";
  const read = input.screen ?? ((address: string) => screenRaw(input.run, address));
  return typedInput(await read(input.address)) ? "input" : null;
}
