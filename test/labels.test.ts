import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { HELPER_ROLES, LABELS, labelArgs, parseTaskKey, ROLES, taskKey } from "../kernel/labels.ts";

// A label is the join between Collie's work and Herdr's resources: a name that drifts is an agent
// that disappears from a list. Every herdr.* literal in the code has to be one this schema names.
const REPO = new URL("../", import.meta.url).pathname;
// The service side reads its labels through this schema; the mod side through core/labels.js,
// which collie-sync copies into each mod. The Python runtimes read them by dict.
const SOURCES = ["kernel", "plugins", "service"];
const MOD_SOURCES = ["core", "lib", "mods"];
/** Not a label: the herdr type declarations a mod's jsconfig points at. */
const NOT_LABELS = new Set(["herdr.d.ts"]);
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
        for (const [, literal] of readFileSync(path, "utf8").matchAll(/"(herdr\.[a-z.]+)"/g)) {
          if (!DECLARED.has(literal) && !NOT_LABELS.has(literal)) undeclared.push(`${path.replace(REPO, "")}: ${literal}`);
        }
      }
    }
    expect(undeclared).toEqual([]);
  });

  test("the mod side's schema names exactly what the service side names", async () => {
    const mod = await import("../core/labels.js");
    expect(Object.entries(mod.LABELS).sort()).toEqual(Object.entries(LABELS).sort());
    expect(mod.ROLES).toEqual([...ROLES]);
    expect(mod.HELPER_ROLES).toEqual([...HELPER_ROLES]);
    expect(mod.taskKey("work-collie", 12)).toBe(taskKey("work-collie", 12));
    expect(mod.parseTaskKey("work-collie#12")).toEqual(parseTaskKey("work-collie#12"));
  });

  test("no mod or shared source spells a herdr label out", () => {
    const undeclared: string[] = [];
    for (const dir of MOD_SOURCES) {
      for (const path of sourcesUnder(join(REPO, dir))) {
        const name = path.replace(REPO, "");
        if (name.endsWith("labels.js") || name.includes("/tests/") || name.endsWith(".test.js") || name.includes("/.last/")) continue;
        for (const [, literal] of readFileSync(path, "utf8").matchAll(/"(herdr\.[a-z.]+)"/g)) {
          if (!DECLARED.has(literal) && !NOT_LABELS.has(literal)) undeclared.push(`${name}: ${literal}`);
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

  test("a mod or shared source that reads LABELS imports it", () => {
    // A file can reference LABELS in code that only runs on one path (e.g. restarting a
    // task's agent), so a missing import survives every test that never takes that path.
    const missing: string[] = [];
    for (const dir of MOD_SOURCES) {
      for (const path of sourcesUnder(join(REPO, dir))) {
        const name = path.replace(REPO, "");
        if (name.endsWith("labels.js") || name.includes("/tests/") || name.endsWith(".test.js") || name.includes("/.last/")) continue;
        const source = readFileSync(path, "utf8");
        if (!/\bLABELS\b/.test(source)) continue;
        if (/(?:^|\n)\s*(?:import\s*\{[^}]*\bLABELS\b[^}]*\}\s*from|(?:export\s+)?const\s+LABELS\s*=)/.test(source)) continue;
        missing.push(name);
      }
    }
    expect(missing).toEqual([]);
  });

});
