import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { HELPER_ROLES, LABELS, labelArgs, parseTaskKey, ROLES, taskKey } from "../kernel/labels.ts";

// A label is the join between Collie's work and Herdr's resources: a name that drifts is an agent
// that disappears from a list. Every herdr.* literal in the code has to be one this schema names.
const REPO = new URL("../", import.meta.url).pathname;
// The service side only. core/, lib/ and the mods carry their own copy of these names (they are
// copied into each mod by collie-sync), and the Python coordinator runtime reads them by dict.
const SOURCES = ["kernel", "plugins", "service"];
const DECLARED = new Set<string>(Object.values(LABELS));

function sourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { out.push(...sourcesUnder(path)); continue; }
    if (/\.(ts|js|mjs)$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe("herdr label schema", () => {
  test("every herdr.* literal in the code is a label this schema names", () => {
    const undeclared: string[] = [];
    for (const dir of SOURCES) {
      for (const path of sourcesUnder(join(REPO, dir))) {
        if (path.endsWith("kernel/labels.ts") || path.includes("/tests/") || path.endsWith(".test.ts") || path.endsWith(".test.js")) continue;
        for (const [literal] of readFileSync(path, "utf8").matchAll(/"(herdr\.[a-z.]+)"/g)) {
          if (!DECLARED.has(literal)) undeclared.push(`${path.replace(REPO, "")}: ${literal}`);
        }
      }
    }
    expect(undeclared).toEqual([]);
  });

  test("a task's label names its list and its id, and reads back", () => {
    expect(taskKey("work-collie", 12)).toBe("work-collie#12");
    expect(parseTaskKey("work-collie#12")).toEqual({ slug: "work-collie", id: 12 });
    expect(parseTaskKey("nope")).toBeNull();
    expect(parseTaskKey(undefined)).toBeNull();
  });

  test("--label arguments come out in a stable order and skip what is unset", () => {
    expect(labelArgs({ role: "driver", task: taskKey("s", 1), taskSpace: undefined })).toEqual([
      "--label", "herdr.role=driver", "--label", "herdr.task=s#1",
    ]);
  });

  test("a helper role is never a driver or a worker", () => {
    for (const role of HELPER_ROLES) expect(ROLES).toContain(role);
    expect(HELPER_ROLES).not.toContain("driver");
    expect(HELPER_ROLES).not.toContain("worker");
  });
});
