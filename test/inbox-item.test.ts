import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { CollieService } from "../service/main.ts";
import { startApiServer } from "../service/answer-server.ts";
import { askOf } from "../protocol/invariants.mjs";
import { judge } from "./support/judge.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const receiptFixture = await Bun.file(new URL("../protocol/fixtures/receipt.json", import.meta.url)).json();
const root = new URL("..", import.meta.url).pathname;
// bin/collie is a program here: the entry runs on the runtime that started the test.
const bun = process.execPath;
const paths: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  while (servers.length) servers.pop()!.close();
  while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true });
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "collie-item-"));
  paths.push(dir);
  return dir;
}

function fakeAgent() {
  const calls: string[][] = [];
  let task: Record<string, any> | null = null;
  return { calls, run: async (args: string[]) => {
    if (args[0] !== "list") calls.push([...args]);
    if (args[0] === "add") {
      task = { ref: "HAT-42", title: args[1], space: "collie", state: "todo", folder: args[args.indexOf("--folder") + 1] };
      return task;
    }
    if (args[0] === "start") return (task = { ...task!, state: "running" });
    if (args[0] === "list") return [];
    if (args[0] === "accept" || args[0] === "done") return (task = { ...task!, state: "done" });
    if (args[0] === "release") return { ok: true };
    return {
      ...task, id: 42, key: "HAT-42", ref: task?.ref ?? "HAT-42", state: "ready", started_at: 1_763_664_030_000, ready_at: Date.now(),
      evidence: { summary: "item 完成", details: "- 已复核", commits: { list: [["abc1234", "item"]] }, proof: { id: "proof-1", title: "tests passed" } },
    };
  } };
}

async function serve(service: CollieService): Promise<string> {
  const server = startApiServer(service, 0, "127.0.0.1");
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  return `http://127.0.0.1:${(server.address() as any).port}`;
}

type Json = Record<string, any>;

async function post(base: string, path: string, body: unknown): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

describe("collie inbox create", () => {
  test("POST /item spawns once and binds a new immutable continuation Decision", async () => {
    const dir = scratch();
    const agent = fakeAgent();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run }, workspaces: { collie: { folder: "/repo/collie" } },
    });
    const base = await serve(service);
    const brief = "# 实现 collie item\n\n只走工具，不在 chat 里伪造状态。";
    const response = await post(base, "/inbox", { space: "collie", title: "实现 collie item", brief, kind: "review" });

    expect(response.status).toBe(200);
    expect(response.body.decision_id).toMatch(/^dc_[0-9a-z]{8,32}$/);
    expect(response.body.item_ref).toBe("HAT-42");
    expect(agent.calls.map((call) => call[0])).toEqual(["add", "start"]);
    const original = service.ledger.decisions.find((decision) => decision.actions.some((action: Json) => action.kind === "spawn_task"))!;
    const binding = service.ledger.decisions.find((decision) => decision.supersedes_ref === original.id)!;
    expect(original).toMatchObject({ origin: "human", run: { kind: "review", task_ref: null } });
    expect(original.playbook).toEqual({ name: "review", version: service.collaboration.playbook("review").version });
    expect(original.actions[0].spawn).toMatchObject({ title: "实现 collie item", base: "current", access: "read" });
    expect(binding).toMatchObject({ run: { kind: "review", task_ref: "HAT-42" }, supersedes_ref: original.id });
    expect(response.body.decision_id).toBe(binding.id);
    // The Task's delivery is collected from the task lifecycle; creation does not hold the caller
    // open until the Task reaches ready.
    expect(service.ledger.receipts).toHaveLength(0);
    expect(new Set(service.ledger.decisions.map((decision) => decision.id)).size).toBe(service.ledger.decisions.length);
    for (const decision of service.ledger.decisions) {
      expect(decision).not.toHaveProperty("state");
      expect(decision).not.toHaveProperty("settled");
      expect(decision).not.toHaveProperty("card");
    }

    // The brief is kept in the Message the item created, and in no file.
    expect(existsSync(join(dir, "items"))).toBe(false);
    expect(service.ledger.inputs.find((message) => message.key.startsWith("human:item:"))).toMatchObject({ content: brief });
    const queue = await service.inboxSnapshot();
    expect(queue.tasks[0]).toMatchObject({ ref: "HAT-42", state: "running" });
    expect(queue.requests).toEqual([]);
    expect(queue.decisions).toEqual([]);
  });

  test("inbox create builds the spawn Decision without waking the headless judge", async () => {
    const dir = scratch();
    const agent = fakeAgent();
    let judged = 0;
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run }, workspaces: { collie: { folder: "/repo/collie" } },
      decide: async () => {
        judged += 1;
        throw new Error("inbox create must not wake the judge");
      },
    });
    const created = await service.inboxCreate({ space: "collie", title: "No judge", brief: "体", kind: "build" });
    expect(judged).toBe(0);
    expect(created.item_ref).toBe("HAT-42");
    const decision = service.ledger.decisions.find((item) => item.id === created.decision_id)!;
    expect(decision).toMatchObject({ decided_by: "system", run: { kind: "build", task_ref: "HAT-42" } });
    expect(agent.calls.map((call) => call[0])).toEqual(["add", "start"]);
    expect(service.ledger.receipts).toHaveLength(0);
  });

  test("invalid item input is rejected without spawning or writing Decisions", async () => {
    const dir = scratch();
    const agent = fakeAgent();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run }, workspaces: { collie: { folder: "/repo/collie" } },
    });
    const base = await serve(service);
    const payloads = [
      { space: "Collie!", title: "ok", brief: "body" },
      { space: "collie", title: "-oops", brief: "body" },
      { space: "collie", title: "has {placeholder}", brief: "body" },
      { space: "collie", title: "", brief: "body" },
      { space: "collie", title: "ok", brief: "   " },
      { space: "collie", title: "ok", brief: "body", kind: "merge" },
    ];
    for (const payload of payloads) expect((await post(base, "/inbox", payload)).status).toBe(400);
    expect(agent.calls).toEqual([]);
    expect(service.ledger.decisions).toEqual([]);
    expect(await service.inboxSnapshot()).toMatchObject({ tasks: [], decisions: [], requests: [] });
  });

  test("AssistantResult continuation reuses the Task and turn_id retry adds no facts", async () => {
    const dir = scratch();
    const agent = fakeAgent();
    let created: Json = {};
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run }, workspaces: { collie: { folder: "/repo/collie" } },
      decide: judge((job: Json) => job.message.key === "human:turn:turn-duplicate-spawn"
        ? { decision: { supersedes_ref: created.decision_id, why: "重复派工", actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
          title: "重复任务", brief_ref: "/tmp/duplicate.md", base: "current", access: "edit",
        } }], run: { kind: "build", task_ref: "HAT-42" } }, request: null, message: null }
        : { decision: { supersedes_ref: created.decision_id, why: "核验同一交付", actions: [], run: { kind: "verify", task_ref: "HAT-42" } }, request: null, message: null }),
    });
    created = await service.inboxCreate({ space: "collie", title: "交付发布方案", brief: "完成发布方案" });
    const input = { space: "collie", turn_id: "turn-verify-1", message: "核验同一交付" };
    const continued = await service.chatTurn(input);
    expect(continued.decision?.id).not.toBe(created.decision_id);
    expect(continued.decision?.run).toMatchObject({ task_ref: "HAT-42" });
    const facts = service.ledger.history("decision").length;
    const retried = await service.chatTurn(input);
    expect(retried).toEqual(continued);
    expect(service.ledger.history("decision")).toHaveLength(facts);
    expect(agent.calls.filter((call) => call[0] === "add")).toHaveLength(1);

    await expect(service.chatTurn({ space: "collie", turn_id: "turn-duplicate-spawn", message: "重复派工" }))
      .rejects.toThrow("continuation cannot spawn_task");
  });

  test("item CLI accepts inline and file briefs and shows the v2 projection", async () => {
    for (const inline of [true, false]) {
      const dir = scratch();
      const agent = fakeAgent();
      const service = new CollieService({
        stateDir: dir, ruleset, agent: { run: agent.run }, workspaces: { collie: { folder: "/repo/collie" } },
      });
      const base = await serve(service);
      writeFileSync(join(dir, "api.json"), JSON.stringify({ host: "127.0.0.1", port: Number(new URL(base).port) }));
      const briefPath = join(dir, "brief.md");
      writeFileSync(briefPath, "# CLI brief\n");
      const child = Bun.spawn([
        bun, join(root, "bin", "collie"), "inbox", "create", "--state-dir", dir,
        "--space", "collie", "--title", inline ? "inline item" : "file item",
        "--brief", inline ? "inline body" : briefPath, "--kind", "build",
      ], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect([code, stderr]).toEqual([0, ""]);
      const result = JSON.parse(stdout);
      expect(result).toEqual({ decision_id: expect.stringMatching(/^dc_/), item_ref: "HAT-42" });

      const shown = Bun.spawn([bun, join(root, "bin", "collie"), "inbox", "show", "--state-dir", dir, "--decision", result.decision_id], { stdout: "pipe", stderr: "pipe" });
      const [shownOut, shownCode] = await Promise.all([new Response(shown.stdout).text(), shown.exited]);
      expect(shownCode).toBe(0);
      expect(JSON.parse(shownOut)).toMatchObject({
        decision_id: result.decision_id, item_ref: "HAT-42", task_ref: "HAT-42", task_state: "running",
        kind: "build", decided_by: "system",
      });
      expect(JSON.parse(shownOut)).not.toHaveProperty("state");
    }
  });
});

describe("collie inbox adopt", () => {
  test("POST /inbox/adopt links an existing Task without starting it or spawning another", async () => {
    const dir = scratch();
    const agent = fakeAgent();
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: agent.run } });
    const base = await serve(service);
    const response = await post(base, "/inbox/adopt", { space: "collie", task_ref: "work-system-weaver#72", title: "Review miergo!168", kind: "review" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ item_ref: "work-system-weaver#72", adopted: true });
    expect(agent.calls).toEqual([]);
    const decision = service.ledger.decisions.find((item) => item.id === response.body.decision_id)!;
    expect(decision).toMatchObject({ actions: [], run: { task_ref: "work-system-weaver#72", kind: "review" } });
    expect((await service.inboxSnapshot()).decisions).toContainEqual({ ...decision, origin_info: expect.objectContaining({ kind: "human", source: "chat" }) });
    const again = await post(base, "/inbox/adopt", { space: "collie", task_ref: "work-system-weaver#72", title: "Review miergo!168", kind: "review" });
    expect(again.body).toMatchObject({ decision_id: response.body.decision_id, adopted: false });
    expect(service.ledger.decisions).toHaveLength(1);
  });

  test("adopt and Receipt retain canonical refs up to 240 chars", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => args[0] === "list" ? [] : { folder: "/repo", ok: true } },
    });
    const ref = `COLL-${"x".repeat(235)}`;
    const adopted = await service.inboxAdopt({ space: "collie", task_ref: ref, title: "long canonical ref" });
    const decision = service.ledger.decisions.find((item) => item.id === adopted.decision_id)!;
    await service.acceptReceipt(decision.id, {
      ...structuredClone(receiptFixture), id: "rc_longref01", decision_ref: decision.id,
      task: { ...receiptFixture.task, id: ref },
    }, "/repo");
    expect(service.ledger.receipts[0].task.id).toBe(ref);
    expect(service.inboxShow({ item: ref }).task_ref).toBe(ref);
    await expect(service.inboxAdopt({ space: "collie", task_ref: "x".repeat(241), title: "too long" })).rejects.toThrow("invalid task_ref");
  });

  test("adopted Tasks recover their folder for Accept and Close without Decision revisions", async () => {
    for (const option of ["accept", "archive"] as const) {
      const dir = scratch();
      const calls: string[][] = [];
      const service = new CollieService({
        stateDir: dir, ruleset,
        agent: { run: async (args: string[]) => {
          if (args[0] !== "list") calls.push([...args]);
          if (args[0] === "list") return [];
          if (args[0] === "show") return { ref: "ADOPT-1", folder: "/adopted" };
          return { ref: "ADOPT-1", state: "done" };
        } },
      });
      const adopted = await service.inboxAdopt({ space: "collie", task_ref: "ADOPT-1", title: "Adopted task", folder: "/adopted" });
      const decision = service.ledger.decisions.find((item) => item.id === adopted.decision_id)!;
      await service.acceptReceipt(decision.id, {
        ...structuredClone(receiptFixture), id: `rc_adopt${option}1`, decision_ref: decision.id,
        task: { ...receiptFixture.task, id: "ADOPT-1" },
      }, "/adopted");
      const before = service.ledger.history("decision").length;
      await service.reply({ task_ref: "ADOPT-1", ...(option === "accept" ? { receipt_ref: `rc_adopt${option}1` } : {}), option, message: "", turn_id: `turn-${option}` });
      expect(calls[0]).toEqual(["show", "ADOPT-1", "--folder", "/adopted", "--json"]);
      expect(calls.at(-1)).toEqual([option === "accept" ? "accept" : "done", "ADOPT-1", "--folder", "/adopted", "--json", "--done-by", "human"]);
      expect(service.ledger.history("decision")).toHaveLength(before);
    }
  });
});

describe("a item whose Decision names a repository", () => {
  test("the repository selects the folder and the canonical Task ref is preserved", async () => {
    const dir = scratch();
    const project = join(dir, "projects", "collie");
    mkdirSync(project, { recursive: true });
    // Collie checks the directory it is told to spawn in: a Task runs in a git repository.
    mkdirSync(join(project, ".git"), { recursive: true });
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => {
        if (args[0] !== "list") calls.push([...args]);
        if (args[0] === "add") return { ref: "COLLIE-7" };
        if (args[0] === "list") return [];
        if (args[0] === "start" || args[0] === "release") return { ok: true };
        return { ref: "COLLIE-7", state: "ready", started_at: 1, ready_at: 2,
          evidence: { summary: "done", details: "- review", commits: { list: [] }, proof: { id: "proof-7", title: "proof" } } };
      } },
      workspaces: { "system-weaver": { folder: dir } },
    });
    const base = await serve(service);
    const response = await post(base, "/inbox", { space: "system-weaver", repodir: project, title: "Review collie", brief: "review it", kind: "review" });
    expect(response.status).toBe(200);
    expect(response.body.item_ref).toBe("COLLIE-7");
    const add = calls.find((call) => call[0] === "add")!;
    expect(add[add.indexOf("--folder") + 1]).toBe(project);
    expect(add).toContain(`playbook=review@${service.collaboration.playbook("review").version}`);
  });

  test("the same key raises the item once, however often it is retried", async () => {
    const dir = scratch();
    const agent = fakeAgent();
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: agent.run }, workspaces: { collie: { folder: dir } } });

    const first = await service.inboxCreate({ space: "collie", title: "Once", brief: "review it", kind: "review", key: "retry-1" });
    const again = await service.inboxCreate({ space: "collie", title: "Once", brief: "review it", kind: "review", key: "retry-1" });

    expect(first.deduped).toBeUndefined();
    expect(again.deduped).toBe(true);
    expect(again.decision_id).toBe(first.decision_id);
    expect(service.ledger.inputs.filter((message) => message.key.startsWith("human:item:"))).toHaveLength(1);
    expect(agent.calls.filter((call) => call[0] === "add")).toHaveLength(1);

    // A different key is a different item.
    await service.inboxCreate({ space: "collie", title: "Twice", brief: "review it", kind: "review", key: "retry-2" });
    expect(service.ledger.inputs.filter((message) => message.key.startsWith("human:item:"))).toHaveLength(2);
    expect(() => service.inboxCreate({ space: "collie", title: "x", brief: "y", key: "bad key" })).toThrow("invalid key");
  });

  test("a repository directory that is not there is rejected before spawning", async () => {
    const dir = scratch();
    const agent = fakeAgent();
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: agent.run }, workspaces: { collie: { folder: "/repo/collie" } } });
    const base = await serve(service);
    const response = await post(base, "/inbox", { space: "collie", repodir: "/nope", title: "x", brief: "y" });
    expect(response.status).toBe(400);
    expect(agent.calls).toEqual([]);
  });
});

describe("public command surfaces", () => {
  test("rejects Task subcommands this service does not answer before touching the Task store", async () => {
    const dir = scratch();
    for (const command of ["review", "verify", "merge", "assistants", "tell-assistant", "tick"]) {
      const child = Bun.spawn([bun, join(root, "bin", "collie"), "task", "--root", dir, command], { stdout: "pipe", stderr: "pipe" });
      const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(code).toBe(2);
      expect(stderr).toContain("add/list/show/edit/start/status/ready/accept/done");
    }
  });

  test("AssistantResult transport persists independent Questions without legacy Decision fields", async () => {
    const dir = scratch();
    const asked = { decision: null, request: { kind: "question", prompt: "Which scope?", context_ref: null,
      task_ref: null, receipt_ref: null, action_ref: null, supersedes_ref: null }, message: null };
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] }, decide: () => asked });
    const base = await serve(service);
    const response = await post(base, "/chat/turn", { space: "collie", turn_id: "turn-question", message: "Which scope?" });
    expect(response.status).toBe(200);
    expect(response.body.decision).toBeNull();
    expect(askOf(response.body.request)?.kind).toBe("question");
    // An ask is a Decision that asks; it acts on nothing.
    expect(service.ledger.decisions.filter((item) => !askOf(item))).toEqual([]);
    expect(service.ledger.asks).toHaveLength(1);
  });

  test("unknown playbooks fail before commit and turn retries stay idempotent", async () => {
    const dir = scratch();
    const envelope = { decision: { why: "noop", actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } }, request: null, message: null };
    let turn: Json = { ...envelope, decision: { ...envelope.decision, playbook: { name: "missing", version: 1 } } };
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] }, workspaces: { collie: { folder: "/repo/collie" } },
      decide: () => turn,
    });
    const base = await serve(service);
    const bad = await post(base, "/chat/turn", { space: "collie", turn_id: "turn-bad-playbook", message: "noop" });
    expect(bad.status).toBe(400);
    expect(service.ledger.decisions).toEqual([]);
    turn = envelope;
    const payload = { space: "collie", turn_id: "turn-retry-1", message: "noop" };
    const first = await post(base, "/chat/turn", payload);
    const second = await post(base, "/chat/turn", payload);
    expect(first.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(service.ledger.decisions).toHaveLength(1);
  });
});
