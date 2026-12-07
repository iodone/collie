// `collie artifact`'s read commands, checked against the vendored adapter on the same store: the
// words an agent reads have to stay byte for byte the same while the service takes them over.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { asVersion, publicOf, pyRepr, slugOf, stamp } from "../kernel/artifacts.ts";
import { artifactRead } from "../service/flows/artifacts.ts";
import { defaultRuntimeRunner } from "../plugins/runtime/runner.ts";

// A version's time is printed in this machine's zone; the vendored command is told the zone the
// test process itself is in, so the two write the same clock.
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const MOD = resolve(import.meta.dir, "../mods/collie-artifacts");
const ADAPTER = join(MOD, "runtime", "artifact_adapter.py");

type Sandbox = { base: string; store: string; files: string; folder: string };

/** A store with one folder's list and one artifact kept in two versions. */
function sandbox(): Sandbox {
  const base = mkdtempSync(join(tmpdir(), "collie-artifacts-"));
  const store = join(base, "store");
  const files = join(store, "files");
  const folder = join(base, "project");
  mkdirSync(folder, { recursive: true });
  for (const version of [1, 2]) {
    mkdirSync(join(files, "art-1", `v${version}`), { recursive: true });
    writeFileSync(join(files, "art-1", `v${version}`, "recipe.json"), `{"v":${version}}`);
  }
  writeFileSync(join(files, "art-1", "v2", ".record.json"), "{}");
  writeFileSync(join(files, "art-1", "v2", ".version"), "2");
  writeFileSync(join(store, "project.json"), JSON.stringify({
    version: 1, folder, kind: "folder", name: "project", slug: "project",
    artifacts: [{
      id: "art-1", title: "Costs", version: 2, folder, publisher: "t1", task: "SHOP-4",
      at: 1_763_664_030_000, created: 1_763_664_000_000, files: ["recipe.json"],
      versions: [{ v: 1, at: 1_763_664_000_000, note: "first" }, { v: 2, at: 1_763_664_030_000 }],
    }],
  }));
  return { base, store, files, folder };
}

const mine = async (args: string[], s: Sandbox) => (await artifactRead({
  args, cwd: s.folder, home: s.base, modDir: MOD,
  env: { COLLIE_ARTIFACTS_HOME: s.store }, run: defaultRuntimeRunner,
})).text;

function theirs(args: string[], s: Sandbox): string {
  try {
    return execFileSync("python3", [ADAPTER, ...args], {
      cwd: s.folder, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: s.base, COLLIE_ARTIFACTS_HOME: s.store, TZ: ZONE },
    });
  } catch (error) {
    // The vendored command fails on stderr, or on stdout when it was asked for JSON.
    const failed = error as { stderr?: string; stdout?: string };
    return `error: ${(failed.stderr || failed.stdout || String(error)).trim()}`;
  }
}

/** What the vendored command writes for a version's time. */
function vendorStamp(ms: number): string {
  return execFileSync("python3", ["-c",
    `import os, time; os.environ["TZ"] = ${JSON.stringify(ZONE)}; time.tzset(); print(time.strftime("%Y-%m-%d %H:%M", time.localtime(${ms} / 1000)))`,
  ], { encoding: "utf8" }).trim();
}

describe("collie artifact's read commands", () => {
  test("a folder's artifacts, as words and as JSON", async () => {
    const s = sandbox();
    expect(await mine(["list"], s)).toBe(theirs(["list"], s));
    expect(await mine(["list", "--json"], s)).toBe(theirs(["list", "--json"], s));
    expect(await mine(["list", "--json"], s)).toContain('"store": ');
  });

  test("every folder's artifacts on the machine", async () => {
    const s = sandbox();
    expect(await mine(["list", "--all", "--json"], s)).toBe(theirs(["list", "--all", "--json"], s));
  });

  test("a folder with nothing published says so", async () => {
    const s = sandbox();
    const empty = join(s.base, "empty");
    mkdirSync(empty, { recursive: true });
    expect(await mine(["list", "--folder", empty], s)).toBe(theirs(["list", "--folder", empty], s));
  });

  test("where a folder's artifacts are listed", async () => {
    const s = sandbox();
    expect(await mine(["where"], s)).toBe(theirs(["where"], s));
    expect(await mine(["where", "--json"], s)).toBe(theirs(["where", "--json"], s));
  });

  test("an artifact and its versions", async () => {
    const s = sandbox();
    expect(await mine(["show", "art-1"], s)).toBe(theirs(["show", "art-1"], s));
    expect(await mine(["show", "art-1", "--json"], s)).toBe(theirs(["show", "art-1", "--json"], s));
    expect(await mine(["show", "art-1"], s)).toContain(vendorStamp(1_763_664_030_000));
  });

  test("an artifact that isn't there", async () => {
    const s = sandbox();
    expect(await mine(["show", "nope"], s).catch((error) => `error: ${error.message}`))
      .toBe(theirs(["show", "nope"], s));
    expect(await mine(["show", "nope", "--json"], s).catch((error) => `error: ${error.message}`))
      .toBe(theirs(["show", "nope", "--json"], s));
  });

  test("a version's files copied out", async () => {
    const s = sandbox();
    const mineOut = join(s.base, "out-mine");
    const theirsOut = join(s.base, "out-theirs");
    expect(await mine(["export", "art-1", "--out", mineOut], s)).toBe(`${join(mineOut, "art-1-v2")}\n`);
    expect(theirs(["export", "art-1", "--out", theirsOut], s)).toBe(`${join(theirsOut, "art-1-v2")}\n`);
    for (const out of [mineOut, theirsOut]) {
      expect(readFileSync(join(out, "art-1-v2", "recipe.json"), "utf8")).toBe('{"v":2}');
      expect(existsSync(join(out, "art-1-v2", ".record.json"))).toBe(false);
      expect(existsSync(join(out, "art-1-v2", ".version"))).toBe(false);
    }
  });

  test("an older version, and one that isn't kept", async () => {
    const s = sandbox();
    const mineOut = join(s.base, "old-mine");
    const theirsOut = join(s.base, "old-theirs");
    expect(await mine(["export", "art-1", "--version", "1", "--out", mineOut, "--json"], s))
      .toBe(theirs(["export", "art-1", "--version", "1", "--out", theirsOut, "--json"], s)
        .replace(theirsOut, mineOut));
    expect(existsSync(join(mineOut, "art-1-v1", "recipe.json"))).toBe(true);
    expect(await mine(["export", "art-1", "--version", "9", "--out", join(s.base, "gone")], s).catch((error) => `error: ${error.message}`))
      .toBe(theirs(["export", "art-1", "--version", "9", "--out", join(s.base, "gone-theirs")], s));
  });

  test("the guide, and the version", async () => {
    const s = sandbox();
    expect(await mine(["guide"], s)).toBe(readFileSync(join(MOD, "ARTIFACTS.md"), "utf8"));
    expect(await mine(["--version"], s)).toBe("1\n");
  });
});

describe("the kernel's words", () => {
  test("a folder's slug", () => {
    expect(slugOf("/home/me", "/home/me")).toBe("home");
    expect(slugOf("/home/me/shop/api", "/home/me")).toBe("shop-api");
    expect(slugOf("/srv/data", "/home/me")).toBe("srv-data");
    expect(slugOf("/", "/home/me")).toBe("root");
  });

  test("what the outside sees of an artifact", () => {
    expect(publicOf({ id: "a", title: "T", version: 2, extra: 1 })).toEqual({
      id: "a", title: "T", version: 2, folder: null, publisher: null, task: null, at: null, created: null, versions: null, files: null,
    });
  });

  test("a version as it is asked for", () => {
    const art = { id: "a", version: 2, versions: [{ v: 1 }, { v: 2 }] };
    expect(asVersion(art, null, () => false)).toEqual({ ...art, latest: 2 });
    expect(asVersion(art, 1, () => true)).toEqual({ ...art, version: 1, latest: 2, files: null });
    expect(() => asVersion(art, 1, () => false)).toThrow("v1 of a isn't kept (only the last 20 versions are). `collie artifact show a` lists them.");
    expect(() => asVersion(art, 3, () => true)).toThrow("isn't kept");
  });

  test("quoting and times the way the vendored command writes them", () => {
    expect(pyRepr("nope")).toBe("'nope'");
    expect(pyRepr("it's")).toBe('"it\'s"');
    expect(stamp(1_763_664_030_000)).toBe(vendorStamp(1_763_664_030_000));
  });
});
