// `collie artifact`: every command the service answers, against a sandbox artifact library. The answers in
// test/goldens/artifacts.json are what these same steps leave in this same sandbox, recorded once;
// the flow has to print the same words. The mod's own CLI test
// (mods/collie-artifacts/tests/artifact-cli.test.sh) covers the service end to end.

import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifactRead } from "../service/flows/artifacts.ts";
import { defaultRuntimeRunner } from "../plugins/runtime/runner.ts";
import { openStateDb } from "../plugins/state/db.ts";
import { storeRoot } from "../plugins/task/store.ts";
import { folderArtifacts, libraryPath, writeArtifacts } from "../plugins/artifacts/library.ts";
import { CASES, runCase, sandbox, tarEntries, type Answer, type Exec, type Recorded } from "./artifacts-fixtures.ts";

const MOD = join(import.meta.dir, "..", "mods", "collie-artifacts");
const GOLDEN = join(import.meta.dir, "goldens", "artifacts.json");
// ARTIFACTS_UPDATE=1 records the answers again; a recorded answer is a contract, so re-record only
// when what a command says changed on purpose, and read the diff.
const UPDATE = process.env.ARTIFACTS_UPDATE === "1";
const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as { cases: Recorded[] };

/** The flow as a command: its words, or the error it would have printed. */
const exec: Exec = async (args, box): Promise<Answer> => {
  const db = openStateDb(join(box.base, "state"));
  try {
    const answer = await artifactRead({
      args, cwd: box.folder, home: box.home, modDir: MOD, env: box.env, run: defaultRuntimeRunner,
      db, taskRoot: storeRoot(join(box.base, "tasks"), db),
    });
    // `pack` answers with a tar: compared by what it holds, not by its bytes.
    return { out: answer.tar === undefined ? answer.text ?? "" : tarEntries(Buffer.from(answer.tar, "base64")), err: "", code: 0 };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return args.includes("--json")
      ? { out: `${message}\n`, err: "", code: 1 }
      : { out: "", err: `${message}\n`, code: 1 };
  } finally {
    db.close();
  }
};

describe("collie artifact", () => {
  for (const item of CASES) {
    test(item.name, async () => {
      const recorded = await runCase(item, exec, sandbox());
      if (UPDATE) {
        const at = golden.cases.findIndex((entry) => entry.name === item.name);
        if (at >= 0) golden.cases[at] = recorded; else golden.cases.push(recorded);
        writeFileSync(GOLDEN, `${JSON.stringify(golden, null, 1)}\n`);
        return;
      }
      expect(recorded).toEqual(golden.cases.find((entry) => entry.name === item.name));
    });
  }

  test("an invalid recipe.json is refused in the port's own words, and nothing is published", async () => {
    const box = sandbox();
    const answer = await exec(["publish", "./broken", "--title", "Broken", "--json"], box);
    expect(answer.code).toBe(1);
    // The baseline quoted CPython's parser here ("Expecting property name enclosed in double quotes:
    // line 1 column 3 (char 2)"); the port says what its own parser says, and refuses the same way.
    expect(JSON.parse(answer.out).error).toStartWith("herdr-app check failed, nothing was published:\nrecipe.json isn't valid JSON:");
    expect(JSON.parse((await exec(["list", "--json"], box)).out).artifacts).toEqual([]);
  });

  test("a folder reached through a symlink names the same artifact list as its real path", () => {
    const box = sandbox();
    const db = openStateDb(join(box.base, "state"));
    const alias = join(box.base, "alias");
    try {
      symlinkSync(box.folder, alias);
      expect(libraryPath(db, box.library, alias, box.home).slug).toBe(libraryPath(db, box.library, box.folder, box.home).slug);
      writeArtifacts(db, box.library, alias, libraryPath(db, box.library, alias, box.home).slug, [
        { id: "art-1", title: "Costs", version: 1, at: 1_763_664_030_000, versions: [{ v: 1, at: 1_763_664_030_000 }] },
      ]);
      expect(folderArtifacts(db, box.library, box.folder).map((art) => art.id)).toEqual(["art-1"]);
    } finally {
      db.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
});

describe("the commands the golden suite does not cover", () => {
  test("open asks the caller's screen, and runs herdr-app in the caller's environment", async () => {
    const box = sandbox();
    const published = await exec(["publish", "./report", "--title", "Coverage by package", "--json"], box);
    const id = JSON.parse(published.out).id as string;
    const calls: { file: string; args: string[]; env?: Record<string, string> }[] = [];
    const run = async (file: string, args: string[], options?: { env?: Record<string, string> }) => {
      calls.push({ file, args, ...(options?.env ? { env: options.env } : {}) });
      return "{}";
    };
    const db = openStateDb(join(box.base, "state"));
    const answer = await artifactRead({
      args: ["open", id, "--json"], cwd: box.folder, home: box.home, modDir: MOD, run,
      env: { ...box.env, HC_TERMINAL_ID: "t9" }, db, taskRoot: storeRoot(join(box.base, "tasks"), db),
    });
    // The caller's terminal is labelled, and herdr-app is run as the caller would run it.
    expect(JSON.parse(answer.text ?? "{}").screen).toBe(true);
    expect(calls[0].file).toBe("hc");
    expect(calls[0].args.slice(0, 2)).toEqual(["label", "t9"]);
    const app = calls.find((call) => call.file === "herdr-app");
    expect(app?.args[0]).toBe("do");
    expect(app?.env?.HERDR_APP_HOME).toBe(box.app);
    // Without a terminal of the caller's, nothing is asked.
    const quiet = await artifactRead({
      args: ["open", id, "--json"], cwd: box.folder, home: box.home, modDir: MOD, run,
      env: { ...box.env, HC_TERMINAL_ID: "" }, db, taskRoot: storeRoot(join(box.base, "tasks"), db),
    });
    expect(JSON.parse(quiet.text ?? "{}").screen).toBe(false);
  });

  test("convert takes no artifact id, and picture needs a version", async () => {
    const box = sandbox();
    const published = await exec(["publish", "./report", "--title", "Coverage by package", "--json"], box);
    const id = JSON.parse(published.out).id as string;
    // The baseline's parser refused both; the port refuses in its own words.
    await expect(exec(["convert", id], box)).resolves.toMatchObject({ code: 1, err: expect.stringContaining("convert takes no artifact id") });
    // The window's own verb, and the words a person would type are not it.
    await expect(exec(["_picture", id], box)).resolves.toMatchObject({ code: 1, err: expect.stringContaining("--version is needed") });
    await expect(exec(["_picture", id, "--json"], box)).resolves.toMatchObject({ code: 1, out: expect.stringContaining('"error"') });
    await expect(exec(["picture", id], box)).resolves.toMatchObject({ code: 1, err: expect.stringContaining("unknown command: picture") });
  });
});
