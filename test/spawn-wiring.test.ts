// A spawn on the service as a machine runs it: nothing injects an agent runner, and a projection
// may hold a task list open while the spawn wants it. Both were ways a dispatch died before its
// first `collie task add` — the runner was never passed to the spawn, and the spawn's own open of
// the list was refused by the one the projection was reading.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { locate, openStore, readList, storePath, storeRoot, type StoreRoot } from "../plugins/task/store.ts";
import { judge } from "./support/judge.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const fixture = await Bun.file(new URL("../protocol/fixtures/decision.json", import.meta.url)).json();
const GIT = Bun.which("git") ?? "git";

const base = mkdtempSync(join(tmpdir(), "collie-spawn-wiring-"));
// What the runtime reads from the environment: another file's leftovers would decide this
// machine's store, settings, worktrees or templates.
const MANAGED = [
  "COLLIE_ARTIFACTS_HOME", "COLLIE_SECRETS_HOME", "COLLIE_TASK_SETTINGS", "COLLIE_TASK_STORE",
  "COLLIE_TASK_TEMPLATES", "COLLIE_WORKTREES", "HC_TERMINAL_ID", "HERDR_APP_HOME", "HERDR_AUTOPILOT_HOME",
  "HERDR_INBOX_RULESET", "HERDR_INBOX_STATE", "HERDR_SPACE", "XDG_STATE_HOME",
];
const environment = new Map([...MANAGED, "HOME"].map((name) => [name, process.env[name]]));

beforeAll(() => {
  for (const name of environment.keys()) delete process.env[name];
  // The service reads settings and templates from HOME: this machine's are the sandbox's.
  process.env.HOME = base;
});

afterAll(() => {
  for (const [name, value] of environment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

/** The sandbox's hc: a terminal for a launch, none listed, one that exists when asked. Whether the
 *  machine has room decides if a start launches or queues, so nothing here may depend on it. */
async function fakeHc(file: string, args: string[]): Promise<string> {
  if (file !== "hc") return "";
  if (args[0] === "run") return JSON.stringify({ address: "t9" });
  if (args[0] === "get") return JSON.stringify({ address: args[1] ?? "t9", state: "live", labels: {} });
  if (args[0] === "ls") return JSON.stringify({ terminals: [] });
  return "";
}

/** A machine's own service: no agent runner is injected, the task command is the service's own. */
function machine(name: string, runtime: (file: string, args: string[]) => Promise<string>, turn: (job: any) => unknown) {
  const dirs = join(base, name);
  const repo = join(dirs, "repo");
  const store = join(dirs, "tasks");
  for (const dir of [repo, store, join(dirs, "state"), join(dirs, "config")]) mkdirSync(dir, { recursive: true });
  const git = (args: string[]) => Bun.spawnSync([GIT, ...args], { cwd: repo });
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "a repo\n");
  git(["add", "README.md"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "init"]);
  const service = new CollieService({
    stateDir: join(dirs, "state"), ruleset, configDir: join(dirs, "config"),
    workspaces: { collie: { folder: repo } },
    taskStore: { dir: store },
    runtime: { run: runtime },
    decide: judge(turn),
  });
  return { service, repo, store };
}

const result = (key: string) => ({
  decision: { ...fixture, origin: "human", event_ref: null, case_ref: null, playbook: null, key },
  request: null,
  message: null,
});

const tasksOf = (root: StoreRoot, slug: string): any[] => readList(root, slug)?.tasks ?? [];

async function until(check: () => boolean, tries = 300): Promise<boolean> {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (check()) return true;
    await Bun.sleep(20);
  }
  return false;
}

/** Why a commit stopped early, as a failure a reader can act on. */
function early(settled: unknown): void {
  if (settled === null) return;
  throw new Error(`the commit settled before its receipt: ${(settled as Error)?.message ?? JSON.stringify(settled)}`);
}

describe("a spawn on a machine's own service", () => {
  test("runs the service's own task command, with no agent runner injected", async () => {
    const { service, repo, store } = machine("spawn", fakeHc, () => result("human:turn:turn-spawn"));
    const root = storeRoot(store, service.db);
    const slug = storePath(root, repo).slug;

    let settled: unknown = null;
    const committing = service.chatTurn({
      space: "collie", repodir: repo, turn_id: "turn-spawn", message: "spawn it",
    }).then((value) => { settled = value; }, (error) => { settled = error; });

    // The add reached the task command: the spawn is under way.
    let added: any[] = [];
    expect(await until(() => { added = tasksOf(root, slug); return added.length === 1; })).toBe(true);
    expect(added[0].title).toBe(fixture.actions[0].spawn.title);
    // Nothing runs the task here, so the commit is waiting for a receipt that will not come.
    early(settled);

    // End the wait: every task command resolves the folder first, so a folder that is gone stops
    // one that is still in flight and the poll after it. (A list file would be written again.)
    rmSync(repo, { recursive: true, force: true });
    await committing;
    expect(settled).toBeInstanceOf(Error);
    expect((settled as Error).message).not.toContain("run is not a function");
  }, 30_000);

  test("takes its turn over the store while a projection holds a list open", async () => {
    const gate = Promise.withResolvers<void>();
    let armed = true;
    const { service, repo, store } = machine("turn", async (file, args) => {
      if (file === "hc" && args[0] === "ls" && armed) { armed = false; await gate.promise; }
      return fakeHc(file, args);
    }, () => result("human:turn:turn-turn"));
    const root = storeRoot(store, service.db);
    const slug = storePath(root, repo).slug;

    await service.taskCommand(["add", "seed task", "--folder", repo, "--space", "collie", "--prompt", "do it", "--json"]);
    // A running task is the one whose terminals a projection reads while it holds the list open.
    const seeded = openStore(root, locate(root, repo));
    seeded.data.tasks[0].state = "running";
    seeded.data.tasks[0].started_at = Date.now();
    seeded.dirty = true;
    seeded.close(true);

    const projecting = service.inboxSnapshot();
    expect(await until(() => !armed)).toBe(true);
    // What the turn is for: a second open in this process is refused while the list is open.
    const refused = (() => {
      try { openStore(root, locate(root, repo)).close(false); return null; }
      catch (error) { return error as Error; }
    })();
    expect(refused?.message).toContain("already locked in this process");

    let settled: unknown = null;
    const committing = service.chatTurn({
      space: "collie", repodir: repo, turn_id: "turn-turn", message: "spawn another",
    }).then((value) => { settled = value; }, (error) => { settled = error; });
    await Bun.sleep(50);
    // The spawn waits for the projection instead of colliding with it.
    early(settled);

    gate.resolve();
    await projecting;
    expect(await until(() => tasksOf(root, slug).length === 2)).toBe(true);

    rmSync(repo, { recursive: true, force: true });
    await committing;
    expect((settled as Error).message).not.toContain("already locked in this process");
  }, 30_000);
});
