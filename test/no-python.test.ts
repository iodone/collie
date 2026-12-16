// A whole task lifecycle on a machine with no Python at all: the entries, the service and the
// tools it calls are all that is on PATH, and a python that would leave a mark if it were ever
// started. Plus the same answer through --on, as another machine's collie gives it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Server } from "node:net";
import { CollieService } from "../service/main.ts";
import { storeRoot } from "../plugins/task/store.ts";
import { openStateDb } from "../plugins/state/db.ts";
import { seedList } from "./support/store.ts";
import { serveApi } from "./support/api.ts";

const REPO = resolve(import.meta.dir, "..");
const CLI = join(REPO, "bin", "collie");
const base = mkdtempSync(join(tmpdir(), "collie-nopython-"));
const home = join(base, "home");
const state = join(home, ".local", "state", "collie");
const folder = join(base, "project");
const bin = join(base, "bin");
const mark = join(base, "python-was-started");
const pathBefore = process.env.PATH ?? "";
// Found before the sandbox narrows PATH: the test makes a repository of its own.
const GIT = Bun.which("git") ?? "git";
const homeBefore = process.env.HOME;
const terminalBefore = process.env.HC_TERMINAL_ID;
let server: Server;
let apiUrl = "";

beforeAll(async () => {
  mkdirSync(state, { recursive: true });
  mkdirSync(folder, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(folder, "README.md"), "a project\n");
  // A core that answers what a task's lifecycle asks of it, and an app that is there.
  writeFileSync(join(bin, "hc"), `#!/bin/sh
case "$1" in
  ls) case "$*" in
        *--label*) echo '{"terminals":[]}' ;;
        *) echo '{"terminals":[{"address":"t1","state":"live","agent":"claude","labels":{"herdr.role":"coordinator","herdr.space":"collie","herdr.tab":"tab1"}}]}' ;;
      esac ;;
  get) echo '{"address":"'"$2"'","state":"live","labels":{"herdr.role":"coordinator"}}' ;;
  run) echo '{"address":"t9"}' ;;
  *) : ;;
esac
exit 0
`);
  writeFileSync(join(bin, "herdr-app"), "#!/bin/sh\nexit 0\n");
  // A python that would leave a mark: nothing may start it.
  for (const name of ["python3", "python", "python3.14"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n: > ${JSON.stringify(mark)}\nexit 1\n`);
  }
  for (const name of ["hc", "herdr-app", "python3", "python", "python3.14"]) chmodSync(join(bin, name), 0o755);
  // The service is this machine's: its HOME, state dir and PATH are the sandbox's, and its CLI is
  // where an install puts it (here, this checkout's). bun is the runtime; python is not here.
  process.env.COLLIE_CLI = CLI;
  // The caller's own terminal is not this machine's: nothing may answer for a Space on its behalf.
  delete process.env.HC_TERMINAL_ID;
  process.env.HOME = home;
  process.env.COLLIE_STATE_DIR = state;
  process.env.COLLIE_ARTIFACTS_HOME = join(home, ".local", "share", "collie", "artifacts");
  // The interpreter is not here; git is, because a repository is part of what this test does.
  process.env.PATH = `${dirname(process.execPath)}:${dirname(GIT)}:${bin}`;
  // Whether this machine has room is not this test's subject: a busy host would hold the start and
  // leave the task queued. The hold file beside the store turns every limit off.
  mkdirSync(join(home, ".local", "share", "collie"), { recursive: true });
  writeFileSync(join(home, ".local", "share", "collie", "machine-hold.json"),
    JSON.stringify({ limits: { start_load: null, start_memory: null, start_disk: null } }));
  const ruleset = await Bun.file(join(REPO, "protocol/fixtures/ruleset.json")).json();
  const service = new CollieService({
    stateDir: state, ruleset, configDir: join(home, ".config", "collie"), workspaces: {},
    taskStore: { dir: join(home, ".local", "share", "collie", "tasks") },
  });
  ({ base: apiUrl, server } = await serveApi(service));
});

afterAll(() => {
  delete process.env.COLLIE_CLI;
  delete process.env.COLLIE_STATE_DIR;
  delete process.env.COLLIE_ARTIFACTS_HOME;
  process.env.PATH = pathBefore;
  if (homeBefore === undefined) delete process.env.HOME; else process.env.HOME = homeBefore;
  // The caller's own terminal belongs to whoever ran the suite, not to this sandbox.
  if (terminalBefore === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = terminalBefore;
  server?.close();
  rmSync(base, { recursive: true, force: true });
});

/** The CLI as a machine without python runs it: only this directory is on PATH. */
async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: folder,
    env: {
      HOME: home, PATH: bin, COLLIE_STATE_DIR: state, COLLIE_API_URL: apiUrl, XDG_CACHE_HOME: join(base, "cache"),
      COLLIE_ARTIFACTS_HOME: join(home, ".local", "share", "collie", "artifacts"),
      COLLIE_TASK_TEMPLATES: join(REPO, "templates"),
    },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { code, out, err };
}

const task = async (args: string[]): Promise<any> => {
  const result = await cli(["task", ...args, "--json"]);
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  return JSON.parse(result.out);
};

describe("a machine with no python", () => {
  test("a task goes from add to ready through the service", async () => {
    const added = await task(["add", "Prepare release", "--prompt", "Ship it", "--folder", folder, "--space", "collie"]);
    expect(added.ref).toBeTruthy();
    const ref = added.ref as string;

    expect((await task(["show", ref, "--folder", folder])).state).toBe("todo");
    expect((await task(["list", "--folder", folder])).tasks.map((row: any) => row.ref)).toContain(ref);

    await task(["start", ref, "--folder", folder, "--space", "collie"]);
    // It joins the queue; the service's own tick starts it when there is room.
    const ticked = await cli(["service", "tick"]);
    expect(ticked.err).toBe("");
    expect(ticked.code).toBe(0);
    expect((await task(["show", ref, "--folder", folder])).state).toBe("running");

    // A status without the agent's own report is refused in words, not handed to an interpreter.
    const status = await cli(["task", "status", ref, "--folder", folder]);
    expect(status.code).not.toBe(0);
    expect(status.err).toContain("Say what you're doing");

    // A task's proof is an artifact; this one is published here, through the same service.
    const proofDir = join(base, "proof");
    mkdirSync(proofDir, { recursive: true });
    writeFileSync(join(proofDir, "recipe.json"), JSON.stringify({
      recipe: 1, blocks: [{ type: "text", md: "**92%** of lines are covered." }],
    }));
    const published = await cli(["artifact", "publish", proofDir, "--title", "Coverage", "--folder", folder, "--json"]);
    expect(published.err).toBe("");
    const proof = JSON.parse(published.out).id as string;
    expect(proof).toBeTruthy();

    await task(["ready", ref, "--folder", folder, "--summary", "It ships.",
      "--details", "Ran the suite; all green.", "--proof", proof]);
    expect((await task(["show", ref, "--folder", folder])).state).toBe("ready");

    await task(["accept", ref, "--folder", folder]);
    expect((await task(["show", ref, "--folder", folder])).state).toBe("done");

    // Nothing in the lifecycle reached for an interpreter.
    expect(existsSync(mark)).toBe(false);
  }, 30_000);


  test("a repo's task, and every refusal, are the service's own words", async () => {
    // A git repo: a task added there works in a worktree, which the port decides for itself.
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });
    const git = (args: string[]) => Bun.spawnSync([GIT, ...args], {
      cwd: repo,
      env: {
        ...process.env, GIT_AUTHOR_NAME: "Collie", GIT_AUTHOR_EMAIL: "collie@example.com",
        GIT_COMMITTER_NAME: "Collie", GIT_COMMITTER_EMAIL: "collie@example.com",
      },
    });
    git(["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "README.md"), "a repo\n");
    git(["add", "README.md"]);
    git(["commit", "-qm", "first"]);

    const added = await cli(["task", "add", "Ship it", "--folder", repo, "--space", "collie", "--json"]);
    expect(added.err).toBe("");
    const made = JSON.parse(added.out);
    expect(made.mode).toBe("worktree");
    expect((await cli(["task", "show", made.ref, "--folder", repo, "--json"])).code).toBe(0);

    // A task with no Space of its own (one an older install wrote), started with none: the port
    // says which Space it needs. A task added now always has one — its Decision needs it.
    const plain = join(base, "plain");
    mkdirSync(plain, { recursive: true });
    const db = openStateDb(state);
    seedList(storeRoot(join(home, ".local", "share", "collie", "tasks"), db), plain, {
      version: 1, folder: plain, kind: "folder", name: "plain", prefix: "PLAIN", next: 2,
      tasks: [{ id: 1, title: "No space", prompt: "", mode: "here", state: "todo", space: null, created_at: 1, depends_on: [] }],
    });
    db.close();
    const noSpace = await cli(["task", "start", "PLAIN-1", "--folder", plain, "--json"]);
    expect(noSpace.code).not.toBe(0);
    expect(`${noSpace.out}${noSpace.err}`).toContain("Which space?");

    // A dependency on another machine or list is refused.
    const foreign = await cli(["task", "add", "Other", "--folder", repo, "--space", "collie", "--depends-on", "vm:ABC-1", "--json"]);
    expect(foreign.code).not.toBe(0);
    expect(`${foreign.out}${foreign.err}`).toContain("a task depends on tasks in its own list");

    // A verb the protocol does not list is refused by the entry.
    const gone = await cli(["task", "merge", made.ref, "--folder", repo]);
    expect(gone.code).toBe(2);
    expect(gone.err).toContain("collie task supports only");

    // None of it reached for an interpreter.
    expect(existsSync(mark)).toBe(false);
  }, 30_000);

  test("--on asks that machine's own collie, and it answers the same", async () => {
    // A core that runs the far machine's collie here, as hc exec would.
    writeFileSync(join(bin, "hc"), `#!/bin/sh
if [ "$1" = "exec" ]; then
  shift 5
  HOME=${JSON.stringify(home)} COLLIE_STATE_DIR=${JSON.stringify(state)} COLLIE_API_URL=${JSON.stringify(apiUrl)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"
fi
exit 0
`);
    chmodSync(join(bin, "hc"), 0o755);
    const remote = await cli(["--on", "vm", "task", "list", "--folder", folder, "--json"]);
    expect(remote.err).toBe("");
    expect(remote.code).toBe(0);
    const local = await cli(["task", "list", "--folder", folder, "--json"]);
    expect(JSON.parse(remote.out)).toEqual(JSON.parse(local.out));
    expect(existsSync(mark)).toBe(false);
  }, 30_000);
});
