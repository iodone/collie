// `collie artifact`'s read commands, checked against the vendored adapter on the same store: the
// words an agent reads have to stay byte for byte the same while the service takes them over.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canRun } from "./probe.ts";
import { asVersion, publicOf, pyRepr, slugOf, stamp } from "../kernel/artifacts.ts";
import { artifactRead } from "../service/flows/artifacts.ts";
import { CollieService } from "../service/main.ts";
import { startAnswerServer } from "../service/answer-server.ts";
import { defaultRuntimeRunner } from "../plugins/runtime/runner.ts";

// A version's time is printed in this machine's zone; the vendored command is told the zone the
// test process itself is in, so the two write the same clock.
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const MOD = resolve(import.meta.dir, "../mods/collie-artifacts");
// The adapter is a baseline, not a mod file: nothing in Collie runs it, and the installer does not
// ship it (it reads the mod's own guide and recipe files, so it stays beside them here).
const ADAPTER = join(MOD, "runtime", "artifact_adapter.py");
// The adapter is the baseline this file compares the service against, so where there is no
// interpreter to run it these comparisons are skipped; the CLI itself is covered end to end by
// mods/collie-artifacts/tests/artifact-cli.test.sh.
const adapterPresent = existsSync(ADAPTER) && canRun("python3", ["-c", "pass"]);

type Sandbox = { base: string; store: string; files: string; folder: string; app: string; bin: string };

/** A store with one folder's list and one artifact kept in two versions. */
function sandbox(): Sandbox {
  const base = mkdtempSync(join(tmpdir(), "collie-artifacts-"));
  const store = join(base, "store");
  const files = join(store, "files");
  const folder = join(base, "project");
  const app = join(base, "app");
  const bin = join(base, "bin");
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(app, "mods"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  // A window and a core that answer: the test must never open a real pane.
  for (const name of ["herdr-app", "hc"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, name), 0o755);
  }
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
  return { base, store, files, folder, app, bin };
}

const REPO = resolve(import.meta.dir, "..");

/** What the service hands over for a command that writes bytes. */
async function mineRaw(args: string[], s: Sandbox): Promise<Buffer> {
  const answered = await artifactRead({
    args, cwd: s.folder, home: s.base, modDir: MOD,
    env: { COLLIE_ARTIFACTS_HOME: s.store, HERDR_APP_HOME: s.app, HC_TERMINAL_ID: "t1", PATH: `${s.bin}:${process.env.PATH ?? ""}` },
    run: defaultRuntimeRunner,
  });
  return Buffer.from(answered.tar ?? "", "base64");
}

function theirsRaw(args: string[], s: Sandbox): Buffer {
  return Bun.spawnSync(["python3", ADAPTER, ...args], {
    cwd: s.folder, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: s.base, COLLIE_ARTIFACTS_HOME: s.store, HERDR_APP_HOME: s.app,
      HC_TERMINAL_ID: "t1", PATH: `${s.bin}:${process.env.PATH ?? ""}`, TZ: ZONE },
  }).stdout;
}

const mine = async (args: string[], s: Sandbox) => (await artifactRead({
  args, cwd: s.folder, home: s.base, modDir: MOD,
  env: { COLLIE_ARTIFACTS_HOME: s.store, HERDR_APP_HOME: s.app, HC_TERMINAL_ID: "t1", PATH: `${s.bin}:${process.env.PATH ?? ""}` },
  run: defaultRuntimeRunner,
})).text;

/** The vendored command's own words: stdout, or what it wrote to stderr when it said nothing on stdout. */
function theirsBoth(args: string[], s: Sandbox): { out: string; err: string } {
  const result = Bun.spawnSync(["python3", ADAPTER, ...args], {
    cwd: s.folder, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: s.base, COLLIE_ARTIFACTS_HOME: s.store, HERDR_APP_HOME: s.app,
      HC_TERMINAL_ID: "t1", PATH: `${s.bin}:${process.env.PATH ?? ""}`, TZ: ZONE },
  });
  return { out: result.stdout.toString(), err: result.stderr.toString() };
}

function theirs(args: string[], s: Sandbox): string {
  try {
    return execFileSync("python3", [ADAPTER, ...args], {
      cwd: s.folder, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: s.base, COLLIE_ARTIFACTS_HOME: s.store, HERDR_APP_HOME: s.app,
        HC_TERMINAL_ID: "t1", PATH: `${s.bin}:${process.env.PATH ?? ""}`, TZ: ZONE },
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

describe.skipIf(!adapterPresent)("collie artifact's read commands", () => {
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

describe.skipIf(!adapterPresent)("the kernel's words", () => {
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

describe.skipIf(!adapterPresent)("collie artifact's write commands", () => {
  test("rm takes the artifact out of the list and off the disk", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    expect(await mine(["rm", "art-1", "--json"], mineBox)).toBe(theirs(["rm", "art-1", "--json"], theirsBox));
    for (const box of [mineBox, theirsBox]) {
      expect(JSON.parse(readFileSync(join(box.store, "project.json"), "utf8")).artifacts).toEqual([]);
      expect(existsSync(join(box.files, "art-1"))).toBe(false);
    }
    expect(await mine(["rm", "art-1"], mineBox).catch((error) => `error: ${error.message}`))
      .toBe(theirs(["rm", "art-1"], theirsBox));
  });

  test("new writes the starting recipe, and refuses to overwrite one", async () => {
    const s = sandbox();
    const mineDir = join(s.base, "new-mine");
    const theirsDir = join(s.base, "new-theirs");
    const mineOut = await mine(["new", mineDir], s);
    const theirsOut = theirs(["new", theirsDir], s);
    expect(mineOut.replaceAll(mineDir, "DIR")).toBe(theirsOut.replaceAll(theirsDir, "DIR"));
    expect(readFileSync(join(mineDir, "recipe.json"), "utf8")).toBe(readFileSync(join(theirsDir, "recipe.json"), "utf8"));
    expect((await mine(["new", mineDir], s).catch((error) => `error: ${error.message}`)).replaceAll(mineDir, "DIR"))
      .toBe(theirs(["new", theirsDir], s).replaceAll(theirsDir, "DIR"));
  });

  test("new --custom writes a panel and its jsconfig", async () => {
    const s = sandbox();
    const mineDir = join(s.base, "custom-mine");
    const theirsDir = join(s.base, "custom-theirs");
    const mineOut = await mine(["new", "--custom", mineDir], s);
    expect(mineOut.replaceAll(mineDir, "DIR")).toBe(theirs(["new", "--custom", theirsDir], s).replaceAll(theirsDir, "DIR"));
    expect(readFileSync(join(mineDir, "main.js"), "utf8")).toBe(readFileSync(join(theirsDir, "main.js"), "utf8"));
    expect(JSON.parse(readFileSync(join(mineDir, "jsconfig.json"), "utf8")))
      .toEqual(JSON.parse(readFileSync(join(theirsDir, "jsconfig.json"), "utf8")));
  });

  test("link has no web app to point at, and says so", async () => {
    const s = sandbox();
    // The vendored command writes that note to stderr; the service's answer is one text, so it is stdout.
    expect(await mine(["link", "art-1"], s)).toBe(theirsBoth(["link", "art-1"], s).err);
    expect(JSON.parse(await mine(["link", "art-1", "--json"], s))).toEqual(JSON.parse(theirs(["link", "art-1", "--json"], s)));
  });

  test("open installs the mod and asks the window", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    const before = process.env.PATH;
    process.env.PATH = `${mineBox.bin}:${before ?? ""}`;
    try {
      const mineOut = await mine(["open", "art-1", "--json"], mineBox);
      process.env.PATH = `${theirsBox.bin}:${before ?? ""}`;
      const theirsOut = theirs(["open", "art-1", "--json"], theirsBox);
      expect(JSON.parse(mineOut)).toEqual(JSON.parse(theirsOut));
      expect(JSON.parse(mineOut)).toMatchObject({ id: "art-1", link: null, window: "art-art-1" });
    } finally {
      process.env.PATH = before;
    }
    // The installed mod is the vendored one's, file for file (the two sandboxes differ only in their folder).
    for (const name of ["artifact.js", "main.js", "recipe-data.js", "recipe-view.js", "recipe.js", "mod.json", ".version"]) {
      expect(readFileSync(join(mineBox.app, "mods", "art-art-1", name), "utf8").replaceAll(mineBox.folder, "FOLDER"))
        .toBe(readFileSync(join(theirsBox.app, "mods", "art-art-1", name), "utf8").replaceAll(theirsBox.folder, "FOLDER"));
    }
  });
});

describe.skipIf(!adapterPresent)("collie artifact publish", () => {
  /** A recipe folder, and a window check that prints the same built UI in both looks. */
  function work(s: Sandbox): string {
    const dir = join(s.base, "report");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "recipe.json"), JSON.stringify({
      recipe: 1,
      blocks: [{ type: "text", md: "**92%** of lines are covered." }],
    }));
    writeFileSync(join(s.bin, "herdr-app"), `#!/bin/sh
cat <<'SPEC'
div .p[Number(16.0)]
  h_flex .gap[Number(8.0)]
    div .w[Number(300.0)]
      text "Package"
    div .w[Number(300.0)]
      text "Coverage"
  div .bg[Str("#ffffff")] .text_color[Str("#f0f0f0")]
    text "faint"
SPEC
`);
    chmodSync(join(s.bin, "herdr-app"), 0o755);
    return dir;
  }

  test("a new version of an artifact: the check's warnings, the store and the installed mod", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    const mineOut = await mine(["publish", "--id", "art-1", work(mineBox), "--title", "Coverage", "--note", "second", "--json"], mineBox);
    const theirsOut = theirs(["publish", "--id", "art-1", work(theirsBox), "--title", "Coverage", "--note", "second", "--json"], theirsBox);
    // Two sandboxes, two clocks: only the words and the shape are the contract.
    const normalise = (text: string, box: Sandbox): string => text
      .replaceAll(box.folder, "FOLDER").replaceAll(box.base, "BASE")
      .replace(/"(at|created)": \d+/g, '"$1": 0');
    expect(normalise(mineOut, mineBox)).toBe(normalise(theirsOut, theirsBox));
    expect(JSON.parse(mineOut)).toMatchObject({ id: "art-1", version: 3, installed: true });
    expect(JSON.parse(mineOut).warnings.length).toBeGreaterThan(0);

    expect(normalise(readFileSync(join(mineBox.store, "project.json"), "utf8"), mineBox))
      .toBe(normalise(readFileSync(join(theirsBox.store, "project.json"), "utf8"), theirsBox));
    for (const name of ["artifact.js", "main.js", "recipe-data.js", "mod.json", ".version"]) {
      expect(normalise(readFileSync(join(mineBox.app, "mods", "art-art-1", name), "utf8"), mineBox))
        .toBe(normalise(readFileSync(join(theirsBox.app, "mods", "art-art-1", name), "utf8"), theirsBox));
    }
    expect(readFileSync(join(mineBox.files, "art-1", "v3", "recipe.json"), "utf8"))
      .toBe(readFileSync(join(theirsBox.files, "art-1", "v3", "recipe.json"), "utf8"));
  });

  test("a new artifact, in words", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    const mineOut = await mine(["publish", work(mineBox), "--title", "Coverage"], mineBox);
    const theirsOut = theirs(["publish", work(theirsBox), "--title", "Coverage"], theirsBox);
    const normalise = (text: string, box: Sandbox): string => text
      .replaceAll(box.folder, "FOLDER").replaceAll(box.base, "BASE")
      .replace(/coverage-[0-9a-f]{4}/g, "ART");
    expect(normalise(mineOut, mineBox)).toBe(normalise(theirsOut, theirsBox));
    expect(mineOut).toContain("The check (light, dark, 320 px wide) found what to fix");
  });

  test("a recipe that is wrong is refused, and nothing is published", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    for (const box of [mineBox, theirsBox]) {
      const dir = join(box.base, "broken");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "recipe.json"), JSON.stringify({ recipe: 1, blocks: [{ type: "nope" }] }));
    }
    expect(await mine(["publish", join(mineBox.base, "broken"), "--title", "Broken", "--json"], mineBox)
      .catch((error) => `error: ${error.message}`))
      .toBe(theirs(["publish", join(theirsBox.base, "broken"), "--title", "Broken", "--json"], theirsBox));
    expect(existsSync(join(mineBox.files, "broken"))).toBe(false);
  });

  test("a custom panel needs --custom, and a task's proof is always a recipe", async () => {
    const s = sandbox();
    const dir = join(s.base, "panel");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "main.js"), "export default class Artifact {}\n");
    expect(await mine(["publish", dir, "--title", "Panel"], s).catch((error) => `error: ${error.message}`))
      .toBe(theirs(["publish", dir, "--title", "Panel"], s));
    // A task's proof is always a recipe: a custom panel may not carry one.
    const proof = await mine(["publish", dir, "--title", "HAT-2: Proof of work", "--custom"], s)
      .catch((error) => `error: ${error.message}`);
    expect(proof).toBe(theirs(["publish", dir, "--title", "HAT-2: Proof of work", "--custom"], s));
    expect(proof).toContain("A task's proof is always a recipe");
  });
});

describe.skipIf(!adapterPresent)("collie artifact across machines", () => {
  test("pack hands a version's files over as a tar, with its record", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    const mineTar = await mineRaw(["pack", "art-1"], mineBox);
    const theirsTar = theirsRaw(["pack", "art-1"], theirsBox);
    const listing = (tar: Buffer): string[] => Bun.spawnSync(["tar", "-tf", "-"], {
      stdin: new Uint8Array(tar), stdout: "pipe", stderr: "pipe",
    }).stdout.toString().trim().split("\n").sort();
    expect(listing(mineTar)).toEqual(listing(theirsTar));
    expect(listing(mineTar)).toContain("./.record.json");
    // The record is what the other machine reads back.
    const record = JSON.parse(Bun.spawnSync(["tar", "-xOf", "-", "./.record.json"], {
      stdin: new Uint8Array(mineTar), stdout: "pipe", stderr: "pipe",
    }).stdout.toString());
    expect(record).toMatchObject({ id: "art-1", version: 2, latest: 2 });
  });

  test("pull installs this machine's artifact as its mod", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    expect(await mine(["pull", "art-1"], mineBox)).toBe(theirs(["pull", "art-1"], theirsBox));
    expect(await mine(["pull", "art-1"], mineBox)).toBe("art-art-1\n");
    for (const name of ["artifact.js", "main.js", ".version"]) {
      expect(readFileSync(join(mineBox.app, "mods", "art-art-1", name), "utf8").replaceAll(mineBox.folder, "FOLDER"))
        .toBe(readFileSync(join(theirsBox.app, "mods", "art-art-1", name), "utf8").replaceAll(theirsBox.folder, "FOLDER"));
    }
  });

  test("pull --from fetches another machine's artifact into this window", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    // The other machine answers `pack`: its own collie (here against a service on a scratch socket),
    // and the vendored adapter for the baseline.
    const state = join(mineBox.base, "state");
    mkdirSync(state, { recursive: true });
    const ruleset = await Bun.file(join(REPO, "protocol/fixtures/ruleset.json")).json();
    const server = startAnswerServer(
      new CollieService({ stateDir: state, ruleset, configDir: join(mineBox.base, "config"), workspaces: {} }),
      join(state, "service.sock"),
    );
    await new Promise((ready) => server.once("listening", ready));
    const before = process.env.HOME;
    process.env.HOME = mineBox.base;
    try {
      writeFileSync(join(mineBox.bin, "hc"), `#!/bin/sh
if [ "$1" = "exec" ]; then
  shift 4
  while [ "$1" != "x" ]; do shift; done
  shift
  COLLIE_STATE_DIR=${JSON.stringify(state)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(REPO, "bin", "collie"))} artifact pack "$@"
fi
exit 0
`);
      chmodSync(join(mineBox.bin, "hc"), 0o755);
      writeFileSync(join(theirsBox.bin, "hc"), `#!/bin/sh
if [ "$1" = "exec" ]; then
  shift 4
  while [ "$1" != "x" ]; do shift; done
  shift
  exec python3 ${JSON.stringify(ADAPTER)} pack "$@"
fi
exit 0
`);
      chmodSync(join(theirsBox.bin, "hc"), 0o755);
      expect(await mine(["pull", "art-1", "--from", "vm", "--json"], mineBox))
        .toBe(theirs(["pull", "art-1", "--from", "vm", "--json"], theirsBox));
      expect(JSON.parse(await mine(["pull", "art-1", "--from", "vm", "--json"], mineBox))).toEqual({ mod: "art-vm-art-1" });
      expect(existsSync(join(mineBox.app, "mods", "art-vm-art-1", "artifact.js"))).toBe(true);
    } finally {
      process.env.HOME = before;
      server.close();
    }
  });
});

describe.skipIf(!adapterPresent)("collie artifact note", () => {
  /** An artifact nobody bound to a task: its note goes to the agent that made it. */
  function unbound(box: Sandbox): void {
    writeFileSync(join(box.store, "other.json"), JSON.stringify({
      version: 1, folder: join(box.base, "other"), kind: "folder", name: "other", slug: "other",
      artifacts: [{
        id: "art-2", title: "Costs", version: 2, folder: join(box.base, "other"), publisher: "t1", task: null,
        at: 1_763_664_030_000, created: 1_763_664_000_000,
        versions: [{ v: 1, at: 1_763_664_000_000 }, { v: 2, at: 1_763_664_030_000 }], files: ["recipe.json"],
      }],
    }));
  }

  /** A core that records what it is sent, and answers ls with one live publisher. */
  function core(box: Sandbox): string {
    const log = join(box.base, "hc.log");
    writeFileSync(join(box.bin, "hc"), `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
if [ "$1" = "ls" ]; then echo '{"terminals":[{"address":"t1","state":"live"}]}'; fi
exit 0
`);
    chmodSync(join(box.bin, "hc"), 0o755);
    return log;
  }

  test("a note goes to the agent that made the artifact", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    unbound(mineBox);
    unbound(theirsBox);
    const mineLog = core(mineBox);
    const theirsLog = core(theirsBox);
    expect(await mine(["note", "art-2", "--text", "Looks good", "--spot", "the chart", "--json"], mineBox))
      .toBe(theirs(["note", "art-2", "--text", "Looks good", "--spot", "the chart", "--json"], theirsBox));
    expect(JSON.parse(await mine(["note", "art-2", "--text", "Looks good", "--json"], mineBox)))
      .toMatchObject({ to: "t1", why: "made it", version: 2, image: null });
    // What was sent is the message the vendored command sends.
    const sent = (log: string): string => readFileSync(log, "utf8").split("\n").find((line) => line.startsWith("send ")) ?? "";
    expect(sent(mineLog).replaceAll(mineBox.folder, "FOLDER")).toBe(sent(theirsLog).replaceAll(theirsBox.folder, "FOLDER"));
    expect(readFileSync(mineLog, "utf8")).toContain("Looks good");
  });

  test("a note on an older version says so, and one with no agent left is refused", async () => {
    const s = sandbox();
    unbound(s);
    core(s);
    // A version that is not the latest: the note says which one it was written on.
    const older = await mine(["note", "art-2", "--text", "On the old one", "--version", "1", "--json"], s);
    expect(JSON.parse(older)).toMatchObject({ version: 1 });
    expect(readFileSync(join(s.base, "hc.log"), "utf8")).toContain("(Written on v1; the latest is v2.)");
    // No live publisher any more: the note has nowhere to go.
    writeFileSync(join(s.bin, "hc"), "#!/bin/sh\nif [ \"$1\" = \"ls\" ]; then echo '{\"terminals\":[]}'; fi\nexit 0\n");
    chmodSync(join(s.bin, "hc"), 0o755);
    expect(await mine(["note", "art-2", "--text", "Hello"], s).catch((error) => `error: ${error.message}`))
      .toBe(theirs(["note", "art-2", "--text", "Hello"], s));
  });
});

describe.skipIf(!adapterPresent)("collie artifact picture", () => {
  /** A custom panel's version, which is what a picture is for. */
  function custom(box: Sandbox): void {
    writeFileSync(join(box.store, "game.json"), JSON.stringify({
      version: 1, folder: join(box.base, "game"), kind: "folder", name: "game", slug: "game",
      artifacts: [{
        id: "art-3", title: "Game", version: 1, folder: join(box.base, "game"), publisher: "t1", task: null,
        at: 1_763_664_030_000, created: 1_763_664_000_000, versions: [{ v: 1, at: 1_763_664_030_000 }], files: ["main.js"],
      }],
    }));
    mkdirSync(join(box.files, "art-3", "v1"), { recursive: true });
    writeFileSync(join(box.files, "art-3", "v1", "main.js"), "export default class Artifact {}\n");
  }

  test("the window's picture of a custom version is kept beside its files", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    custom(mineBox);
    custom(theirsBox);
    for (const box of [mineBox, theirsBox]) {
      writeFileSync(join(box.base, "shot.png"), "a picture\n");
    }
    const mineOut = await mine(["picture", "art-3", "--version", "1", "--image", join(mineBox.base, "shot.png"), "--json"], mineBox);
    const theirsOut = theirs(["picture", "art-3", "--version", "1", "--image", join(theirsBox.base, "shot.png"), "--json"], theirsBox);
    const normalise = (text: string): string => text.replace(/"picture": \d+/g, '"picture": 0');
    expect(normalise(mineOut)).toBe(normalise(theirsOut));
    for (const box of [mineBox, theirsBox]) {
      expect(readFileSync(join(box.files, "art-3", "v1", ".window.png"), "utf8")).toBe("a picture\n");
      const version = JSON.parse(readFileSync(join(box.store, "game.json"), "utf8")).artifacts[0].versions[0];
      expect(version.kind).toBe("custom");
      expect(typeof version.picture).toBe("number");
    }
    expect(await mine(["picture", "art-3", "--version", "1", "--image", join(mineBox.base, "shot.png")], mineBox))
      .toBe("Kept the picture of art-3 v1.\n");
  });

  test("a recipe needs no picture, and a version that is not kept has none", async () => {
    const s = sandbox();
    custom(s);
    writeFileSync(join(s.base, "shot.png"), "a picture\n");
    expect(await mine(["picture", "art-1", "--version", "2", "--image", join(s.base, "shot.png")], s)
      .catch((error) => `error: ${error.message}`))
      .toBe(theirs(["picture", "art-1", "--version", "2", "--image", join(s.base, "shot.png")], s));
    expect(await mine(["picture", "art-3", "--version", "9", "--image", join(s.base, "shot.png")], s)
      .catch((error) => `error: ${error.message}`))
      .toBe(theirs(["picture", "art-3", "--version", "9", "--image", join(s.base, "shot.png")], s));
    expect(await mine(["picture", "art-3", "--version", "1"], s).catch((error) => `error: ${error.message}`))
      .toBe(theirs(["picture", "art-3", "--version", "1"], s));
  });
});

describe.skipIf(!adapterPresent)("collie artifact convert", () => {
  /** An older GPUI artifact, and a window that draws it as a tree the converter reads. */
  function older(box: Sandbox, spec: string, live = false): void {
    writeFileSync(join(box.store, "old.json"), JSON.stringify({
      version: 1, folder: join(box.base, "old"), kind: "folder", name: "old", slug: "old",
      artifacts: [{
        id: "art-4", title: "Old panel", version: 1, folder: join(box.base, "old"), publisher: "t1", task: null,
        at: 1_763_664_030_000, created: 1_763_664_000_000, versions: [{ v: 1, at: 1_763_664_030_000 }],
        files: ["main.js", "pic.svg"],
      }],
    }));
    mkdirSync(join(box.files, "art-4", "v1"), { recursive: true });
    writeFileSync(join(box.files, "art-4", "v1", "main.js"),
      live ? "export default class A { render() { return div().on_click(() => {}); } }\n" : "export default class A {}\n");
    writeFileSync(join(box.files, "art-4", "v1", "pic.svg"), "<svg/>\n");
    writeFileSync(join(box.bin, "herdr-app"), `#!/bin/sh
cat <<'SPEC'
${spec}
SPEC
`);
    chmodSync(join(box.bin, "herdr-app"), 0o755);
  }

  const SPEC = `div .p[Number(16.0)]
  text "Coverage"
  h_flex .font_semibold[]
    text "Package"
    text "Coverage"
  h_flex
    text "api"
    text "88%"
  image "pic.svg"`;

  test("an older artifact is drawn once and written out as a recipe", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    older(mineBox, SPEC);
    older(theirsBox, SPEC);
    const mineOut = join(mineBox.base, "out");
    const theirsOut = join(theirsBox.base, "out");
    const mineAnswer = await mine(["convert", "--out", mineOut, "--json"], mineBox);
    const theirsAnswer = theirs(["convert", "--out", theirsOut, "--json"], theirsBox);
    // Two sandboxes: only the paths differ.
    expect(mineAnswer.replaceAll(mineBox.base, "BASE")).toBe(theirsAnswer.replaceAll(theirsBox.base, "BASE"));
    expect(readFileSync(join(mineOut, "art-4", "recipe.json"), "utf8"))
      .toBe(readFileSync(join(theirsOut, "art-4", "recipe.json"), "utf8"));
    expect(readFileSync(join(mineOut, "art-4", "pic.svg"), "utf8")).toBe("<svg/>\n");
    expect(JSON.parse(readFileSync(join(mineOut, "art-4", "recipe.json"), "utf8")).recipe).toBe(1);
  });

  test("one that answers clicks is left for a recipe written by hand", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    older(mineBox, SPEC, true);
    older(theirsBox, SPEC, true);
    expect(await mine(["convert", "--json"], mineBox)).toBe(theirs(["convert", "--json"], theirsBox));
    expect(JSON.parse(await mine(["convert", "--json"], mineBox)).by_hand[0].why).toContain("it answers clicks");
    // --force converts what it draws now.
    expect(JSON.parse(await mine(["convert", "--force", "--json"], mineBox)).converted).toHaveLength(1);
  });

  test("a recipe written by hand is published in the maker's name, and not installed", async () => {
    const mineBox = sandbox();
    const theirsBox = sandbox();
    older(mineBox, SPEC);
    older(theirsBox, SPEC);
    for (const box of [mineBox, theirsBox]) {
      const dir = join(box.base, "hand");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "recipe.json"), JSON.stringify({ recipe: 1, blocks: [{ type: "text", md: "By hand." }] }));
    }
    expect(await mine(["convert", "--id", "art-4", "--recipe", join(mineBox.base, "hand")], mineBox))
      .toBe(theirs(["convert", "--id", "art-4", "--recipe", join(theirsBox.base, "hand")], theirsBox));
    const art = (box: Sandbox): Json => JSON.parse(readFileSync(join(box.store, "old.json"), "utf8")).artifacts[0];
    expect(art(mineBox).version).toBe(2);
    expect(art(mineBox).publisher).toBe("t1");
    expect(art(mineBox).at).toBe(art(theirsBox).at);
    expect(art(mineBox).versions.at(-1)).toMatchObject({ v: 2, kind: "recipe" });
    // Kept, not installed: the window installs it when it is opened.
    expect(existsSync(join(mineBox.app, "mods", "art-art-4"))).toBe(false);
  });
});
