// One scenario, one sandbox, one trace of everything observable.
//
// The task layer has to leave the six effects docs/SERVICE-STRUCTURE.md §3 names: stdout JSON and
// exit codes, the task store, herdr.* labels, the terminals started and killed, the files written,
// and the sequence of hc calls. test/effects/golden holds the trace each scenario leaves; a run of
// the layer is compared against it, so a change in what a command does shows up here.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { slugOf, storeFiles, storeRoot, type StoreRoot } from "../../plugins/task/store.ts";
import { libraryPath as artifactSlug, writeArtifacts } from "../../plugins/artifacts/library.ts";
import { openStateDb } from "../../plugins/state/db.ts";
import { seedList } from "../support/store.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";

export type Json = unknown;
export type Step = { argv: string[]; given?: Record<string, Json>; then?: Record<string, Json>; artifacts?: Json[] };
export type Scenario = { name: string; repo?: boolean; settings?: Record<string, Json>; files?: Record<string, string>; steps: Step[] };
export type Trace = {
  steps: { argv: string[]; exit: number; json: Json }[];
  store: Record<string, Json>;
  labels: Record<string, Record<string, string>>;
  terminals: { started: Json[]; killed: string[] };
  files: Record<string, string>;
  hc: string[][];
};

const REPO = join(new URL("./", import.meta.url).pathname, "../..");
const FAKE_HC = join(REPO, "test/effects/fake-hc.ts");
// The sandbox PATH only holds the fake hc and the system tools, so the interpreter is resolved here.
const BUN = spawnSync("which", ["bun"], { encoding: "utf8" }).stdout?.trim() || "bun";
// The fake itself and the harness's own bookkeeping are not effects of a command.
const NOT_EFFECTS = new Set([
  "bin/hc", "state.json", "trace.jsonl",
  // The store's own file: its bytes are not an effect (a page's layout is not one), and what it
  // holds is the `store` effect.
  "state.db", "state.db-shm", "state.db-wal",
]);

export function loadScenario(path: string): Scenario {
  const scenario = JSON.parse(readFileSync(path, "utf8")) as Scenario;
  if (!scenario?.name || !Array.isArray(scenario.steps)) throw new Error(`${path} needs a name and steps`);
  return scenario;
}

export type Sandbox = {
  root: string;
  folder: string;
  env: Record<string, string>;
  statePath: string;
  tracePath: string;
  /** The sandbox's hc: the same fake a command reaches through PATH. */
  runtime: RuntimeRunner;
  /** The task store the sandbox's commands read and write. */
  taskRoot: StoreRoot;
};
// How one implementation of the task layer runs a command in a sandbox.
export type StepRunner = (argv: string[], box: Sandbox) => { status: number; stdout: string } | Promise<{ status: number; stdout: string }>;

function sandbox(scenario: Scenario): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "collie-effects-"));
  mkdirSync(join(root, "folder"), { recursive: true });
  // What locate() resolves: a symlinked temp directory must not change the folder's identity.
  const folder = realpathSync(join(root, "folder"));
  if (scenario.repo) {
    // A repository with one commit on main, written the same way every run: a commit's hash is
    // its content, so the author and the date are fixed here.
    const gitEnv = {
      ...process.env, GIT_AUTHOR_NAME: "Collie", GIT_AUTHOR_EMAIL: "collie@example.com",
      GIT_AUTHOR_DATE: "2026-01-02T03:04:05+00:00", GIT_COMMITTER_NAME: "Collie",
      GIT_COMMITTER_EMAIL: "collie@example.com", GIT_COMMITTER_DATE: "2026-01-02T03:04:05+00:00",
    };
    spawnSync("git", ["init", "-q", "-b", "main", folder], { encoding: "utf8", env: gitEnv });
    writeFileSync(join(folder, "README.md"), "the folder\n");
    spawnSync("git", ["-C", folder, "add", "README.md"], { encoding: "utf8", env: gitEnv });
    spawnSync("git", ["-C", folder, "commit", "-q", "-m", "first"], { encoding: "utf8", env: gitEnv });
  }
  for (const dir of ["tasks", "templates", "artifacts", "worktrees", "bin"]) mkdirSync(join(root, dir), { recursive: true });
  const taskRoot = storeRoot(join(root, "tasks"), openStateDb(root));
  writeFileSync(join(root, "settings.json"), JSON.stringify(scenario.settings ?? {}, null, 2));
  // Files a scenario starts from; {{store}} is this folder's list, {{folder}} its path. A task list
  // and an artifact list are seeded into the stores; any other file under that name is written as
  // it stands.
  const store = `${slugOf(taskRoot, folder)}.json`;
  for (const [name, text] of Object.entries(scenario.files ?? {})) {
    const body = text.split("{{folder}}").join(folder);
    if (name === "tasks/{{store}}") { seedList(taskRoot, folder, JSON.parse(body)); continue; }
    if (name === "artifacts/{{store}}") {
      const artifacts = join(root, "artifacts");
      writeArtifacts(taskRoot.db, artifacts, folder, artifactSlug(taskRoot.db, artifacts, folder, taskRoot.home).slug, JSON.parse(body).artifacts ?? []);
      continue;
    }
    const path = join(root, name.split("{{store}}").join(store));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  // The sandbox PATH holds no interpreter by name, so the fake carries the one that runs it.
  writeFileSync(join(root, "bin/hc"), `#!${BUN}\n${readFileSync(FAKE_HC, "utf8")}`);
  chmodSync(join(root, "bin/hc"), 0o755);
  writeFileSync(join(root, "state.json"), JSON.stringify({ next: 1, terminals: {} }, null, 2));
  writeFileSync(join(root, "trace.jsonl"), "");
  const statePath = join(root, "state.json");
  const tracePath = join(root, "trace.jsonl");
  // hc refuses to run outside the account's own environment, so HOME, HERDR_APP_HOME, HC_SESSION
  // and HC_SOCKET stay as they are; only Collie's own directories and PATH move.
  const env = {
    ...process.env,
    COLLIE_TASK_STORE: join(root, "tasks"),
    COLLIE_TASK_SETTINGS: join(root, "settings.json"),
    COLLIE_TASK_TEMPLATES: join(root, "templates"),
    COLLIE_ARTIFACTS_HOME: join(root, "artifacts"),
    COLLIE_WORKTREES: join(root, "worktrees"),
    COLLIE_EFFECTS_STATE: statePath,
    COLLIE_EFFECTS_TRACE: tracePath,
    PATH: `${join(root, "bin")}:/usr/bin:/bin`,
    // A fixed terminal the sandbox can be "run from", so space lookup is part of the trace
    // without depending on whoever runs the tests.
    HC_TERMINAL_ID: "t1",
  } as Record<string, string>;
  const runtime: RuntimeRunner = async (file, args) => {
    const run = spawnSync(join(root, "bin", file), args.map((arg) => String(arg)), { cwd: folder, env, encoding: "utf8" });
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error(`${file} ${args.join(" ")} failed: ${run.stderr}`);
    return run.stdout;
  };
  return { root, folder, env, statePath, tracePath, runtime, taskRoot };
}

// A terminal's labels carry the list's key, whose slug is this sandbox's.
function substitute(value: Json, sandbox: Sandbox): Json {
  const slug = slugOf(sandbox.taskRoot, sandbox.folder);
  if (typeof value === "string") return value.split("{{folder}}").join(sandbox.folder).split("{{slug}}").join(slug);
  if (Array.isArray(value)) return value.map((item) => substitute(item, sandbox));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, Json>).map(([key, item]) => [key, substitute(item, sandbox)]));
  }
  return value;
}

// Reading the same thing twice is not an effect; killing or labelling twice is. Repeated identical
// reads collapse to their first occurrence, every mutation keeps its place in the sequence.
const READ_COMMANDS = new Set(["ls", "get", "read", "server", "machine", "file"]);
function distinctReads(calls: string[][]): string[][] {
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const call of calls) {
    const key = JSON.stringify(call);
    if (READ_COMMANDS.has(call[0]) && seen.has(key)) continue;
    seen.add(key);
    out.push(call);
  }
  return out;
}

function mutate(sandbox: Sandbox, mutation: Record<string, Json> | undefined): void {
  if (!mutation) return;
  const state = JSON.parse(readFileSync(sandbox.statePath, "utf8"));
  for (const [address, patch] of Object.entries(mutation)) {
    state.terminals[address] = { address, state: "live", labels: {}, ...state.terminals[address], ...(substitute(patch, sandbox) as object) };
  }
  writeFileSync(sandbox.statePath, JSON.stringify(state, null, 2));
}

// `ready` wants a proof artifact: the store's artifact list, written before the step that needs it.
function seedArtifacts(box: Sandbox, artifacts: Json[]): void {
  const lists = storeFiles(box.taskRoot);
  if (lists.length !== 1) throw new Error(`artifacts need exactly one store, found ${lists.length}`);
  const store = join(box.root, "artifacts");
  writeArtifacts(box.taskRoot.db, store, box.folder, artifactSlug(box.taskRoot.db, store, box.folder, box.taskRoot.home).slug, artifacts);
}

// A started task leaves a tracker polling its terminal; once that terminal is killed the tracker
// records the agent's end in the store. Wait for it then, or the snapshot races that write. A
// tracker watching a live, agent-running terminal writes nothing, so there is nothing to wait for.
function settle(box: Sandbox): void {
  const state = JSON.parse(readFileSync(box.statePath, "utf8"));
  const ended = Object.values(state.terminals as Record<string, { state?: string }>).some((terminal) => terminal.state !== "live");
  if (!ended) return;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (spawnSync("pgrep", ["-f", `_track .*--folder ${box.folder}`], { encoding: "utf8" }).status !== 0) return;
    spawnSync("sleep", ["0.05"], { encoding: "utf8" });
  }
}

const isEpochMs = (value: number): boolean => Number.isInteger(value) && value >= 1_600_000_000_000 && value <= 2_100_000_000_000;

// A store key and a label carry the folder path with separators turned into dashes, so the
// sandbox shows up in more shapes than the path itself.
function scrubbers(root: string, folder: string): [string, string][] {
  const forms = (path: string): string[] => {
    // A store key is the folder with the home directory dropped and separators turned into dashes.
    const home = homedir();
    const relative = path.startsWith(`${home}/`) ? path.slice(home.length + 1) : path;
    // A store key is a slug: separators and everything else outside [A-Za-z0-9._-] become dashes,
    // and the leading and trailing ones go. With the home directory dropped when the path is under
    // it, and kept when it is not — the tests run against a home of their own, so both shapes turn
    // up, and a trace has to survive either.
    const slug = (text: string): string =>
      text.replace(/^\/+/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+/, "").replace(/-+$/, "");
    return [path, relative, path.replace(/\//g, "-"), relative.replace(/\//g, "-"),
      path.replace(/[^A-Za-z0-9._-]+/g, "-"), relative.replace(/[^A-Za-z0-9._-]+/g, "-"),
      slug(path), slug(relative)];
  };
  // The checkout is this machine's too: a recorded trace has to survive a move.
  const machine: [string, string][] = [
    ...forms(REPO).map((form) => [form, "$REPO"] as [string, string]),
    ...forms(homedir()).map((form) => [form, "$HOME"] as [string, string]),
  ];
  return [...machine, ...forms(root).map((form) => [form, "$S"] as [string, string]), ...forms(folder).map((form) => [form, "$FOLDER"] as [string, string])]
    .filter(([form]) => form.length > 0)
    .sort((a, b) => b[0].length - a[0].length);
}

// Sandbox paths and wall-clock times differ per run; everything else has to match exactly.
export function scrub(input: string, root: string, folder: string): string {
  let out = input;
  for (const [form, placeholder] of scrubbers(root, folder)) out = out.split(form).join(placeholder);
  return out
    .replace(/1[6-9]\d{11}/g, "<ts>")
    // A starts phrase names a moment on the wall clock ("Starts Fri 9:00 (in 6h)"): its words move
    // with the day, so only its shape is compared here; kernel/when.ts pins the words.
    .replace(/Starts [^"]*?\(in [^)]*\)/g, "Starts <clock> (in <span>)")
    // Codex's trusted-hook hash covers this checkout's own path, so it differs per worktree; its
    // value for fixed inputs is pinned in test/launch-argv.test.ts.
    .replace(/sha256:[0-9a-f]{64}/g, "sha256:<digest>")
}

export function normalize(value: Json, root: string, folder: string): Json {
  const text = (input: string): string => scrub(input, root, folder);
  if (typeof value === "string") return text(value);
  if (typeof value === "number") return isEpochMs(value) ? "<ts>" : value;
  if (Array.isArray(value)) return value.map((item) => normalize(item, root, folder));
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, Json>)
      .map(([key, item]) => [text(key), normalize(item, root, folder)] as [string, Json])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries);
  }
  return value;
}

function filesUnder(root: string, folder: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, entry.name);
      // A git directory's internals (objects, index, logs) are not an effect; the files a worktree
      // holds are.
      if (entry.isDirectory()) { if (entry.name === ".git") continue; walk(path); continue; }
      const rel = relative(root, path);
      if (NOT_EFFECTS.has(rel) || rel.endsWith(".tmp")) continue;
      const text = readFileSync(path, "utf8");
      const normalized = rel.endsWith(".json")
        ? JSON.stringify(normalize(JSON.parse(text), root, folder))
        : (normalize(text, root, folder) as string);
      out[scrub(rel, root, folder)] = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
    }
  };
  walk(root);
  return out;
}

// Runs one scenario against an implementation of the task layer and returns everything it did.
export async function runScenario(scenario: Scenario, run: StepRunner): Promise<Trace> {
  const box = sandbox(scenario);
  const terminalBefore = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = "t1";
  try {
    const steps: Trace["steps"] = [];
    for (const step of scenario.steps) {
      mutate(box, step.given);
      if (step.artifacts) seedArtifacts(box, step.artifacts);
      const argv = step.argv.map((arg) => arg.split("{{folder}}").join(box.folder));
      if (!argv.includes("--json")) argv.push("--json");
      const result = await run(argv, box);
      let json: Json = null;
      try { json = JSON.parse(result.stdout); } catch { json = normalize(result.stdout.trim(), box.root, box.folder); }
      steps.push({ argv: normalize(argv, box.root, box.folder) as string[], exit: result.status, json: normalize(json, box.root, box.folder) });
      mutate(box, step.then);
      // The next step observes whatever a tracker wrote about a terminal this step ended.
      settle(box);
    }
    const calls = readFileSync(box.tracePath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const cli = calls.filter((call) => call.by === "cli");
    const state = JSON.parse(readFileSync(box.statePath, "utf8"));
    const store: Record<string, Json> = {};
    for (const data of storeFiles(box.taskRoot)) {
      store[scrub(`${data.slug}.json`, box.root, box.folder)] = normalize(data, box.root, box.folder);
    }
    const labels: Record<string, Record<string, string>> = {};
    for (const [address, terminal] of Object.entries(state.terminals as Record<string, { labels?: Record<string, string> }>).sort()) {
      labels[address] = normalize(terminal.labels ?? {}, box.root, box.folder) as Record<string, string>;
    }
    return {
      steps,
      store,
      labels,
      terminals: {
        started: cli.filter((call) => call.argv[0] === "run")
          .map((call) => normalize({ argv: call.argv, cwd: call.cwd }, box.root, box.folder)),
        killed: cli.filter((call) => call.argv[0] === "kill").map((call) => call.argv[1] as string),
      },
      files: filesUnder(box.root, box.folder),
      hc: distinctReads(cli
        .map((call) => normalize(call.argv, box.root, box.folder) as string[])),
    };
  } finally {
    if (terminalBefore === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = terminalBefore;
    // A started task leaves a tracker polling the sandbox; it is not part of what we compare.
    spawnSync("pkill", ["-f", `_track .*--folder ${box.folder}`], { encoding: "utf8" });
    rmSync(box.root, { recursive: true, force: true });
  }
}

