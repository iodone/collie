import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (!process.versions.bun) {
  const result = spawnSync("bun", [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}

const { CollieService } = await import("../service/main.ts");
const { serveApi } = await import("./support/api.ts");
const { projectWork } = await import("../mods/collie-inbox/core/inbox-projection.js");
const { ticketStage, workLabel, workSuggestions } = await import("../mods/collie-inbox/lib/inbox-queue.js");

const root = resolve(new URL("..", import.meta.url).pathname);
const scratch = mkdtempSync(join(tmpdir(), "collie-e2e-inbox-"));
const state = join(scratch, "state");
const project = join(scratch, "repo");
mkdirSync(project, { recursive: true });
const env = { ...process.env, COLLIE_STATE_DIR: state };
const collie = join(root, "bin", "collie");
const space = "collie";
const now = Date.now();
const turn = (name) => `e2e-inbox-actions-${now}-${name}`;
const title = (name) => `collie-e2e-${name}`;
const arg = (args, name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

const tasks = [];
const artifacts = new Map();
let nextTask = 914;
let nextArtifact = 1;
function task(ref) {
  const found = tasks.find((item) => item.ref === ref);
  assert.ok(found, `unknown fake Task ${ref}`);
  return found;
}
async function agent(args) {
  const [command] = args;
  if (command === "list") return [{ folder: project, slug: "e2e", tasks: tasks.map((item) => ({ ...item })) }];
  if (command === "add") {
    const id = nextTask++;
    const ref = `E2E-${id}`;
    const promptFile = arg(args, "--prompt-file");
    const item = {
      id, key: `e2e#${id}`, ref, title: args[1], prompt: promptFile ? readFileSync(promptFile, "utf8") : arg(args, "--prompt") ?? "",
      space: arg(args, "--space") ?? space, state: "todo", created_at: Date.now(), started_at: null, ready_at: null, done_at: null,
      autoReady: Boolean(promptFile), agents: [], depends_on: [], worktree: project, branch: "main", start: "HEAD", base: "main", base_set: false,
    };
    tasks.push(item);
    return { ...item };
  }
  const item = task(args[1]);
  if (command === "show") {
    if (item.autoReady && item.state === "running") {
      item.state = "ready";
      item.ready_at = Date.now();
      item.summary = "spawn delivery is ready";
      item.details = "spawn completed in the isolated fixture";
      item.proof = { id: "art-e2e-spawn", title: "spawn proof" };
    }
    return {
      ...item,
      evidence: {
        summary: item.summary, details: item.details, commits: { list: [] },
        proof: item.proof ? { ...item.proof } : null,
      },
    };
  }
  if (command === "start") {
    item.state = "running";
    item.started_at = Date.now();
  } else if (command === "ready") {
    item.state = "ready";
    item.ready_at = Date.now();
    item.summary = arg(args, "--summary");
    item.details = arg(args, "--details");
    const id = arg(args, "--proof");
    item.proof = { id, title: artifacts.get(id)?.title ?? id };
  } else if (command === "accept" || command === "done") {
    item.state = "done";
    item.done_at = Date.now();
    item.done_by = "human";
  } else if (command !== "release") throw new Error(`unexpected fake Task command: ${command}`);
  return { ...item };
}
async function runtime(_file, args) {
  const command = args[1];
  if (command === "publish") {
    const id = `art-e2e-${nextArtifact++}`;
    const item = { id, title: arg(args, "--title"), folder: arg(args, "--folder"), task_ref: arg(args, "--task") };
    artifacts.set(id, item);
    return JSON.stringify(item);
  }
  if (command === "list") return JSON.stringify({ artifacts: [...artifacts.values()] });
  if (command === "rm") {
    artifacts.delete(args[2]);
    return JSON.stringify({ id: args[2], removed: true });
  }
  throw new Error(`unexpected fake Artifact command: ${command}`);
}

async function execute(file, args, input = null) {
  const child = spawn(file, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const completed = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderr || `${file} exited ${code}`)));
  });
  if (input) child.stdin.write(input);
  child.stdin.end();
  await completed;
  return stdout;
}
// The entries are programs (bun), as a machine without Python runs them.
async function run(args, input) {
  return JSON.parse(await execute(collie, args, input));
}
async function snapshot() {
  return JSON.parse(await execute(collie, ["inbox"]));
}
function request(prompt, taskRef = null, receiptRef = null, name = "question") {
  return run(["coordinator", "commit", "--space", space, "--file", "-", "--turn-id", turn(name)], JSON.stringify({
    decision: null,
    request: { kind: "question", prompt, context_ref: null, task_ref: taskRef, receipt_ref: receiptRef, action_ref: null, supersedes_ref: null },
    message: null,
  }));
}
async function publish(ref, name) {
  const dir = mkdtempSync(join(tmpdir(), "collie-e2e-proof-"));
  try {
    writeFileSync(join(dir, "recipe.json"), JSON.stringify({ recipe: 1, blocks: [{ type: "text", md: `Proof for ${title(name)}` }] }));
    // Awaited: the folder must still be there while the publish reads it.
    return await run(["artifact", "publish", dir, "--title", title(`${name}-proof`), "--folder", project, "--task", ref, "--json"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
async function readyTask(name) {
  const created = await run(["task", "add", title(name), "--prompt", `Exercise ${name} through public Collie commands.`, "--folder", project, "--space", space, "--json"]);
  await run(["task", "start", created.ref, "--folder", project, "--space", space, "--json"]);
  const proof = await publish(created.ref, name);
  const ready = await run(["task", "ready", created.ref, "--folder", project, "--summary", `${name} delivery is ready`, "--details", `- Summary for ${name}\n- Proof remains linked`, "--proof", proof.id, "--json"]);
  assert.ok(ready.receipt?.id, `${name} did not return a Receipt`);
  return { ref: created.ref, receipt: ready.receipt, decision: ready.decision };
}
function accept(ref, receipt, name) {
  return run(["reply", "--space", space, "--task", ref, "--receipt", receipt.id, "--option", "accept", "--turn-id", turn(name)]);
}
const workFor = (works, ref) => works.filter((work) => work.task_ref === ref);

const ruleset = JSON.parse(readFileSync(join(root, "protocol", "fixtures", "ruleset.json"), "utf8"));
const service = new CollieService({ stateDir: state, configDir: join(scratch, "config"), ruleset,
  agent: { run: agent }, runtime: { run: runtime }, workspaces: { collie: { folder: project } },
  // A receipt continues through the Coordinator, and this sandbox has no agent to ask: it decides
  // that nothing more is needed.
  decide: () => ({ decision: { why: "nothing more to do", actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } }, request: null, message: null }) });
const { base, server } = await serveApi(service);
env.COLLIE_API_URL = base;

try {
  const brief = join(scratch, "spawn.md");
  writeFileSync(brief, "A new spawn must be visible immediately in Inbox.");
  const spawned = await run(["coordinator", "commit", "--space", space, "--file", "-", "--turn-id", turn("spawn")], JSON.stringify({
    decision: {
      why: title("spawn"), actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
        title: title("spawn"), brief_ref: brief, base: "current", access: "edit",
        repodir: null, acceptance: ["改动已提交"], proof_required: ["commit:*"],
      } }],
      run: { kind: "build", task_ref: null },
    },
    request: null, message: null,
  }));
  const spawnedRef = spawned.decision?.run?.task_ref;
  assert.ok(spawnedRef, "spawn returned no canonical Task ref");
  let works = projectWork(await snapshot());
  assert.equal(workFor(works, spawnedRef).length, 1, "new spawn must create exactly one active Work row");

  const acceptedFixture = await readyTask("accept");
  works = projectWork(await snapshot());
  let acceptedWork = workFor(works, acceptedFixture.ref)[0];
  assert.equal(ticketStage(acceptedWork), "needs", "ready Task must need acceptance");
  assert.ok(workSuggestions(acceptedWork).some((item) => item.option === "accept"), "ready Task must offer Accept without a Request");
  await accept(acceptedFixture.ref, acceptedFixture.receipt, "accept");
  works = projectWork(await snapshot());
  acceptedWork = workFor(works, acceptedFixture.ref)[0];
  assert.equal(acceptedWork.task?.state, "done", "Accept must finish the Task");
  assert.equal(ticketStage(acceptedWork), "settled", "accepted Task without a pending Request must be Settled");
  assert.equal(workLabel(acceptedWork), "Settled · Accepted");

  const pendingFixture = await readyTask("pending");
  await accept(pendingFixture.ref, pendingFixture.receipt, "pending-accept");
  const pending = await request(`${title("pending")}: done Task still needs an answer`, pendingFixture.ref, pendingFixture.receipt.id, "pending");
  works = projectWork(await snapshot());
  const pendingWork = workFor(works, pendingFixture.ref)[0];
  assert.ok(pendingWork, "done Task with a pending Request must remain visible");
  assert.equal(pendingWork.task?.state, "done");
  assert.equal(pendingWork.request_id, pending.request.request_id);
  assert.equal(ticketStage(pendingWork), "needs", "pending Request must take precedence over done Task");

  const beforeNoop = new Set(works.map((work) => work.id));
  await run(["coordinator", "commit", "--space", space, "--file", "-", "--turn-id", turn("noop")], JSON.stringify({
    decision: { why: title("noop"), actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } },
    request: null, message: null,
  }));
  const standalone = await request(`${title("standalone")}: choose the next step`, null, null, "standalone");
  works = projectWork(await snapshot());
  const standaloneWork = works.find((work) => work.request_id === standalone.request.request_id);
  assert.ok(standaloneWork, "standalone Question must render without a Decision or Task");
  assert.equal(standaloneWork.task_ref, null);
  assert.equal(ticketStage(standaloneWork), "needs", "standalone Question must not become phantom Todo");
  assert.equal(works.filter((work) => !beforeNoop.has(work.id) && work.id !== standalone.request.request_id).length, 0,
    "Decision-only noop must not create an active Work row");

  await run(["coordinator", "commit", "--space", space, "--file", "-", "--turn-id", turn("continuation")], JSON.stringify({
    decision: {
      why: title("continuation"), actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: acceptedFixture.ref },
      supersedes_ref: acceptedFixture.decision.id,
    },
    request: null, message: null,
  }));
  works = projectWork(await snapshot());
  assert.equal(workFor(works, acceptedFixture.ref).length, 1, "continuation must not duplicate Task Work");
  const groups = await run(["task", "list", "--all", "--json"]);
  assert.equal(groups.flatMap((group) => group.tasks ?? []).filter((item) => item.ref === acceptedFixture.ref).length, 1,
    "continuation must not add another Task");

  console.log(`PASS: ${spawnedRef} spawn; ${acceptedFixture.ref} ready Accept + continuation; ${pending.request.request_id} pending-over-done; ${standalone.request.request_id} standalone Question; no phantom Todo or duplicate Work.`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  rmSync(scratch, { recursive: true, force: true });
}
