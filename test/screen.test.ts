import { describe, expect, test } from "bun:test";
import { vendorPresent } from "./vendor.ts";
import { spawnSync } from "node:child_process";
import { screenRows, typedInput } from "../plugins/agent/screen.ts";

// Whether the person is typing into an agent's input line decides whether a cut-off turn is nudged
// now: this test runs the vendored command on fixed repaints (test/vendor-screen.py) and compares
// the ported parser with it.
// The vendored command's answer for fixed inputs, where it can be run: without it these
// comparisons are skipped (npm run test:baseline runs them).
const vendor = vendorPresent ? JSON.parse(spawnSync("python3", [new URL("./vendor-screen.py", import.meta.url).pathname], {
  cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}).stdout) : {};

const RAWS: Record<string, string> = {
  empty_prompt: "\x1b[2J\x1b[H\x1b[1;1H❯ \x1b[2mtry \"fix the login\"\x1b[0m",
  typed: "\x1b[2J\x1b[Hsome output\r\n❯ fix the login bug\x1b[0m",
  two_lines: "\x1b[H\x1b[1;1H❯ first line\r\nsecond line\x1b[0m",
  box: "\x1b[H\x1b[1;1H❯ \x1b[0m\x1b[2;1H────────\x1b[3;1Hbelow the box",
  no_prompt: "\x1b[H\x1b[1;1Hjust output\x1b[0m",
  dim_only: "\x1b[H\x1b[1;1H❯ \x1b[2mplaceholder\x1b[0m",
  codex: "\x1b[H\x1b[1;1H› \x1b[2msuggestion\x1b[0m",
  cursor_moves: "\x1b[H\x1b[1;1Habc\x1b[1;3Hx\x1b[5G\x1b[2;1H❯ typed\x1b[0m",
  empty: "",
};

const portedRows = (raw: string): Record<string, Record<string, [string, boolean]>> => {
  const out: Record<string, Record<string, [string, boolean]>> = {};
  for (const [row, line] of screenRows(raw)) {
    const cells: Record<string, [string, boolean]> = {};
    for (const [col, [char, dim]] of line) cells[String(col)] = [char, dim];
    out[String(row)] = cells;
  }
  return out;
};

describe.skipIf(!vendorPresent)("a terminal's screen", () => {
  test("every repaint's rows are the vendored command's", () => {
    for (const [name, raw] of Object.entries(RAWS)) expect(portedRows(raw)).toEqual(vendor.rows[name]);
  });

  test("what the person typed is the vendored command's", () => {
    for (const [name, raw] of Object.entries(RAWS)) expect(typedInput(raw)).toBe(vendor.typed[name]);
    // The dim placeholder is not what they typed; the words under a prompt are.
    expect(typedInput(RAWS.empty_prompt)).toBe("");
    expect(typedInput(RAWS.typed)).toBe("fix the login bug");
    expect(typedInput(RAWS.two_lines)).toBe("first line\nsecond line");
  });
});
