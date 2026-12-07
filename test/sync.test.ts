// bin/collie-sync: the copies in each mod stay equal to their one source. A copy edited by hand is
// never overwritten, and a copy in a mod lib/COPIES doesn't list is named.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";

const SYNC = resolve(import.meta.dir, "../bin/collie-sync");

/** A root with two shared files and three mods; `stale` adds a copy in a mod COPIES doesn't list. */
function root(options: { stale?: boolean } = {}): string {
  const base = mkdtempSync(join(tmpdir(), "collie-sync-"));
  mkdirSync(join(base, "lib"), { recursive: true });
  mkdirSync(join(base, "core"), { recursive: true });
  writeFileSync(join(base, "lib", "COPIES"), "ui.js: mod-a mod-b\ncore/labels.js: mod-a\n");
  writeFileSync(join(base, "lib", "ui.js"), "// shared ui\nconst x = 1;\n");
  writeFileSync(join(base, "core", "labels.js"), "// shared labels\n");
  for (const mod of ["mod-a", "mod-b"]) mkdirSync(join(base, "mods", mod, "lib"), { recursive: true });
  mkdirSync(join(base, "mods", "mod-a", "core"), { recursive: true });
  if (options.stale) {
    mkdirSync(join(base, "mods", "mod-c", "lib"), { recursive: true });
    writeFileSync(join(base, "mods", "mod-c", "lib", "ui.js"), "// shared ui\nconst x = 99;\n");
  }
  return base;
}

function sync(base: string, ...args: string[]): { code: number; out: string; err: string } {
  const result = Bun.spawnSync([process.execPath, SYNC, "--root", base, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

describe("collie-sync", () => {
  test("copies are written, and what it wrote is remembered", () => {
    const base = root();
    const first = sync(base);
    expect(first.code).toBe(0);
    expect(first.out).toBe("synced mods/mod-a/lib/ui.js\nsynced mods/mod-b/lib/ui.js\nsynced mods/mod-a/core/labels.js\n"
      + "collie-sync: 3 change(s)\n");
    expect(readFileSync(join(base, "mods", "mod-a", "lib", "ui.js"), "utf8")).toBe("// shared ui\nconst x = 1;\n");
    expect(readFileSync(join(base, "mods", "mod-a", "core", "labels.js"), "utf8")).toBe("// shared labels\n");
    expect(existsSync(join(base, "lib", ".last", "ui.js"))).toBe(true);
    expect(sync(base, "--check")).toMatchObject({ code: 0, out: "collie-sync: all 3 copies match lib/ and core/\n" });
  });

  test("a copy edited by hand is never overwritten", () => {
    const base = root();
    sync(base);
    writeFileSync(join(base, "lib", "ui.js"), "// shared ui\nconst x = 2;\n");
    writeFileSync(join(base, "mods", "mod-a", "lib", "ui.js"), "// shared ui\nconst x = 3; // mine\n");
    const result = sync(base);
    expect(result.code).toBe(1);
    expect(result.err).toContain("mods/mod-a/lib/ui.js was edited by hand: keep it with `bin/collie-sync --from mods/mod-a/lib/ui.js`");
    expect(readFileSync(join(base, "mods", "mod-a", "lib", "ui.js"), "utf8")).toContain("mine");
    // The other mod, which this tool wrote last time, still follows the source.
    expect(readFileSync(join(base, "mods", "mod-b", "lib", "ui.js"), "utf8")).toBe("// shared ui\nconst x = 2;\n");
  });

  test("--from keeps a hand-edited copy: it becomes the source", () => {
    const base = root();
    sync(base);
    writeFileSync(join(base, "mods", "mod-a", "lib", "ui.js"), "// shared ui\nconst x = 3; // mine\n");
    const result = sync(base, "--from", join(base, "mods", "mod-a", "lib", "ui.js"));
    expect(result.code).toBe(0);
    expect(result.out).toContain("lib/ui.js <- mods/mod-a/lib/ui.js");
    expect(readFileSync(join(base, "lib", "ui.js"), "utf8")).toBe("// shared ui\nconst x = 3; // mine\n");
    expect(readFileSync(join(base, "mods", "mod-b", "lib", "ui.js"), "utf8")).toBe("// shared ui\nconst x = 3; // mine\n");
  });

  test("--from a file that isn't a listed copy is refused", () => {
    const base = root();
    sync(base);
    const result = sync(base, "--from", join(base, "lib", "ui.js"));
    expect(result.code).toBe(1);
    expect(result.err).toContain("is not a copy listed in lib/COPIES");
  });

  test("a copy in a mod lib/COPIES does not list is named", () => {
    const base = root({ stale: true });
    sync(base);
    const result = sync(base, "--check");
    expect(result.code).toBe(1);
    expect(result.err).toContain("mods/mod-c/lib/ui.js looks like a copy of lib/ui.js: add mod-c to lib/COPIES");
  });

  test("--check and --dry-run write nothing", () => {
    const base = root();
    const check = sync(base, "--check");
    expect(check.code).toBe(1);
    expect(check.err).toContain("mods/mod-a/lib/ui.js differs from lib/ui.js");
    expect(existsSync(join(base, "mods", "mod-a", "lib", "ui.js"))).toBe(false);
    const dry = sync(base, "--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.out).toBe("would sync lib/ui.js -> mods/mod-a/lib/ui.js\n"
      + "would sync lib/ui.js -> mods/mod-b/lib/ui.js\n"
      + "would sync core/labels.js -> mods/mod-a/core/labels.js\n");
    expect(existsSync(join(base, "mods", "mod-a", "lib", "ui.js"))).toBe(false);
  });

  test("a missing source, and a mod that is gone, are told apart", () => {
    const base = root();
    sync(base);
    writeFileSync(join(base, "lib", "COPIES"), "ui.js: mod-a mod-b\ncore/labels.js: mod-a\ngone.js: mod-a\n");
    const result = sync(base, "--check");
    expect(result.code).toBe(1);
    expect(result.err).toContain("lib/gone.js is missing");
  });

  test("a mod that is gone is named, not written", () => {
    const base = root();
    sync(base);
    writeFileSync(join(base, "lib", "COPIES"), "ui.js: mod-a mod-b\ncore/labels.js: mod-a mod-gone\n");
    const result = sync(base, "--check");
    expect(result.code).toBe(1);
    expect(result.err).toContain("mods/mod-gone/core/labels.js: mods/mod-gone is gone (remove it from lib/COPIES)");
    expect(existsSync(join(base, "mods", "mod-gone"))).toBe(false);
  });

  test("the modes are exclusive, and a root without lib/COPIES is refused", () => {
    const base = root();
    expect(sync(base, "--check", "--dry-run").code).toBe(2);
    const empty = mkdtempSync(join(tmpdir(), "collie-sync-empty-"));
    const result = Bun.spawnSync([process.execPath, SYNC, "--root", empty], { stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("is missing");
  });
});
