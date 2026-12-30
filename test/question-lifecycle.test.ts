import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { askOf, questionChoices } from "../protocol/invariants.mjs";
import { judge } from "./support/judge.ts";
import { serveApi } from "./support/api.ts";
import { scratchRoot, seedList } from "./support/store.ts";

type Json = Record<string, any>;

const event = await Bun.file(new URL("../protocol/fixtures/input.json", import.meta.url)).json();
const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const paths: string[] = [];
const scratch = () => { const path = mkdtempSync(join(tmpdir(), "collie-question-")); paths.push(path); return path; };
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });

/** A task layer with several existing Tasks. `show` reports ready with verifiable evidence. */
function taskRunner(initial: Json[], options: {
  runningOnce?: boolean; failStartOnce?: boolean; failSwitchOnce?: boolean; failShowOnce?: boolean; live?: string[];
} = {}) {
  const tasks = new Map<string, Json>(initial.map((task) => [task.ref, { ...task }]));
  const calls: string[][] = [];
  const switched = new Set<string>();
  let failStart = Boolean(options.failStartOnce);
  let failSwitch = Boolean(options.failSwitchOnce);
  let failShow = Boolean(options.failShowOnce);
  const agentAtWork = (task: Json) => task.state === "running"
    && (task.status === "working"
      || (task.status === "needs" && !["stopped", "attention"].includes(String(task.needs ?? ""))));
  let round = 0;
  const run = async (args: string[]) => {
    if (args[0] !== "list") calls.push([...args]);
    const ref = args[1];
    if (args[0] === "list") {
      const all = [...tasks.values()];
      return all.length ? [{ folder: all[0].folder, tasks: all.map((task) => ({ ...task })) }] : [];
    }
    if (args[0] === "add") {
      const task = { ref: "NEW-1", title: args[1], space: "collie", folder: args[args.indexOf("--folder") + 1], state: "todo" };
      tasks.set(task.ref, task);
      return task;
    }
    if (args[0] === "start") {
      const task = tasks.get(ref)!;
      if (failStart) {
        failStart = false;
        throw new Error(`start failed for ${ref}`);
      }
      if (agentAtWork(task) || (options.live ?? []).includes(ref)) {
        throw new Error(`${ref} is already running (t1live). Use switch to replace it.`);
      }
      switched.add(ref);
      tasks.set(ref, { ...task, state: "running", status: null, needs: null, started_at: Date.now() });
      return tasks.get(ref);
    }
    if (args[0] === "switch") {
      const task = tasks.get(ref)!;
      if (failSwitch) {
        failSwitch = false;
        throw new Error(`switch failed for ${ref}`);
      }
      if (task.state !== "running" && task.state !== "ready") {
        throw new Error(`${ref} is ${task.state}; only running or ready tasks can switch agents.`);
      }
      switched.add(ref);
      tasks.set(ref, { ...task, state: "running", status: "working", needs: null, started_at: Date.now() });
      return tasks.get(ref);
    }
    if (args[0] === "show") {
      const task = tasks.get(ref);
      if (!task) throw new Error(`No task ${ref}`);
      if (task.state === "ready" || task.state === "done") return task;
      if (failShow && args.includes("--evidence")) {
        failShow = false;
        throw new Error(`show failed for ${ref}`);
      }
      if (options.runningOnce && !switched.has(ref)) return { ...task, state: "running" };
      round += 1;
      const ready = {
        ...task, state: "ready", ready_at: round + 1, started_at: task.started_at ?? 1,
        summary: `ready ${round}`, details: "verified",
        evidence: {
          summary: `ready ${round}`, details: "verified",
          commits: { list: [["abc1234", "work"]] },
          proof: { id: `proof-${round}`, title: "tests passed" },
        },
      };
      tasks.set(ref, ready);
      return ready;
    }
    if (args[0] === "done" || args[0] === "accept") {
      const task = tasks.get(ref) ?? { ref, space: "collie", folder: initial[0]?.folder };
      const done = { ...task, state: "done" };
      tasks.set(ref, done);
      return done;
    }
    if (args[0] === "release") return { ok: true };
    return { ok: true };
  };
  return { calls, tasks, run };
}

const reviewSpawn = (object: Json) => ({
  decision: {
    why: "Review this MR", actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
      title: "Review MR", brief_ref: "/tmp/review.md", base: "current", access: "edit", repodir: null,
      object, acceptance: ["reviewed"], proof_required: ["commit:*"],
    } }], run: { kind: "review", task_ref: null },
  },
  request: null, message: null,
});

const questionAsk = (prompt: string, extra: Json = {}) => ({
  decision: null,
  request: {
    kind: "question", prompt, context_ref: null, task_ref: null, receipt_ref: null,
    action_ref: null, supersedes_ref: null, ...extra,
  },
  message: null,
});

async function twoBoundTasks(dir: string, objectId = "mr!93", options: { runningOnce?: boolean } = {}) {
  const agent = taskRunner([
    { ref: "T-1", title: "One", space: "collie", folder: dir, state: "ready", started_at: 1 },
    { ref: "T-2", title: "Two", space: "collie", folder: dir, state: "ready", started_at: 1 },
  ], options);
  // The Task rows live in the state database, so the object index resolves the refs the same way
  // a real task store does.
  seedList(scratchRoot(dir), dir, {
    prefix: "T", next: 3,
    tasks: [
      { id: 1, title: "One", space: "collie", state: "ready", started_at: 1, created_at: 1 },
      { id: 2, title: "Two", space: "collie", state: "ready", started_at: 1, created_at: 1 },
    ],
  });
  let replyJudgments = 0;
  const service = new CollieService({
    stateDir: dir, ruleset,
    agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
    workspaces: { collie: { folder: dir } },
    decide: judge((job) => {
      if (job.message.reply) replyJudgments += 1;
      return reviewSpawn({ kind: "mr", id: objectId });
    }),
  });
  await service.inboxAdopt({ space: "collie", task_ref: "T-1", title: "One", object: { kind: "mr", id: objectId } });
  await service.inboxAdopt({ space: "collie", task_ref: "T-2", title: "Two", object: { kind: "mr", id: objectId } });
  const asked = await service.chatTurn({ space: "collie", turn_id: `turn-ask-${objectId}`, message: `Review ${objectId}` });
  return { agent, service, asked, replyJudgments: () => replyJudgments };
}

describe("question context payload and structured answers", () => {
  test("a multi-Task question carries an immutable payload and a structured choice continues the chosen Task", async () => {
    const dir = scratch();
    const { agent, service, asked, replyJudgments } = await twoBoundTasks(dir);
    expect(asked.decision).toBeNull();
    expect(askOf(asked.request)?.kind).toBe("question");
    const requestId = asked.request!.id;

    const inbox = await service.inboxSnapshot();
    expect(inbox.requests).toHaveLength(1);
    const request = inbox.requests[0];
    expect(request).toMatchObject({ request_id: requestId, kind: "question", status: "pending", task_ref: null });
    expect(request.context_ref).toMatch(/^collie:fact:context:ctx_/);
    expect(request.context.object).toMatchObject({ kind: "mr", id: "mr!93" });
    expect(request.context.candidates.map((candidate: Json) => [candidate.task_ref, candidate.state]))
      .toEqual([["T-1", "ready"], ["T-2", "ready"]]);
    expect(request.context.candidates.every((candidate: Json) =>
      candidate.effect.kind === "continue" && candidate.effect.to_state === "running")).toBe(true);
    expect(request).not.toHaveProperty("options");
    expect(request.context).not.toHaveProperty("options");
    expect(questionChoices(request.context).map((choice: Json) => choice.option))
      .toEqual(["continue:T-1", "continue:T-2"]);

    // A comment, with or without --comment, records a human Message and leaves the Request pending.
    const decisions = service.ledger.decisions.length;
    await service.reply({ request_id: requestId, message: "Let me check", turn_id: "turn-comment" });
    await service.reply({ request_id: requestId, message: "Just a note", comment: true, turn_id: "turn-comment-flag" });
    expect(replyJudgments()).toBe(0);
    expect(service.ledger.decisions.length).toBe(decisions);
    expect((await service.inboxSnapshot()).requests.map((item: Json) => item.request_id)).toEqual([requestId]);

    // An explicit Task that differs from the selected option is refused before anything is recorded.
    await expect(service.reply({
      request_id: requestId, task_ref: "T-1", option: "continue:T-2", message: "", turn_id: "turn-conflict",
    })).rejects.toThrow("reply task_ref does not match the selected option");
    expect(service.ledger.inputs.some((input) => input.reply?.turn_id === "turn-conflict")).toBe(false);

    // Choosing a candidate settles the Request in the same round and continues that Task.
    const replied = await service.reply({
      request_id: requestId, option: "continue:T-2", message: "", turn_id: "turn-continue-t2",
    });
    expect(replied.result).not.toBeNull();
    expect(replied.reply.reply).toMatchObject({ request_id: requestId, option: "continue:T-2", task_ref: "T-2" });
    expect(replied.reply.object).toEqual({ kind: "task", id: "T-2" });
    const continuation = service.ledger.decisions.find((decision) =>
      decision.decided_by === "system" && decision.actions.length === 0 && decision.run?.task_ref === "T-2");
    expect(continuation).toBeTruthy();
    expect(continuation).toMatchObject({ origin: "human", actions: [], run: { task_ref: "T-2" } });
    expect(continuation!.occurrence).toMatchObject({ object_key: "task:T-2", kind: "task" });
    const after = await service.inboxSnapshot();
    expect(after.requests).toEqual([]);
    expect(after.decisions.some((decision: Json) =>
      decision.id === continuation!.id && decision.run.task_ref === "T-2")).toBe(true);
    expect(after.tasks.find((task: Json) => task.ref === "T-2")?.state).toBe("ready");
    expect(agent.calls.filter((call) => call[0] === "start").map((call) => call[1])).toContain("T-2");
    expect(agent.calls.filter((call) => call[0] === "add")).toEqual([]);
  });

  test("a Task-scoped question hangs task_ref and its structured answer continues the Task", async () => {
    const dir = scratch();
    const agent = taskRunner([
      { ref: "T-9", title: "Needs a decision", space: "collie", folder: dir, state: "running", status: "needs", needs: "question", started_at: 1 },
    ], { runningOnce: true });
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
      workspaces: { collie: { folder: dir } },
      decide: judge(() => questionAsk("Continue T-9?", { task_ref: "T-9" })),
    });
    const asked = await service.chatTurn({ space: "collie", turn_id: "turn-task-question", message: "What next?" });
    expect(askOf(asked.request)).toMatchObject({ kind: "question", task_ref: "T-9" });

    const inbox = await service.inboxSnapshot();
    expect(inbox.requests).toHaveLength(1);
    expect(inbox.requests[0]).toMatchObject({ request_id: asked.request!.id, task_ref: "T-9", context: null });
    const work = inbox.requests[0];
    expect(questionChoices(work.context, work.task_ref).map((choice: Json) => choice.option)).toEqual(["continue:T-9"]);

    const replied = await service.reply({
      request_id: asked.request!.id, option: "continue:T-9", message: "", turn_id: "turn-continue-t9",
    });
    expect(replied.result).not.toBeNull();
    const continuation = service.ledger.decisions.find((decision) =>
      decision.decided_by === "system" && decision.actions.length === 0 && decision.run?.task_ref === "T-9");
    expect(continuation).toBeTruthy();
    expect(agent.calls.filter((call) => call[0] === "switch").map((call) => call[1])).toEqual(["T-9"]);
    expect(agent.calls.filter((call) => call[0] === "start")).toEqual([]);
    expect(agent.calls.filter((call) => call[0] === "add")).toEqual([]);
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });

  test("a single bound needs-you Task is continued with switch instead of start", async () => {
    const dir = scratch();
    const agent = taskRunner([
      { ref: "T-7", title: "Needs a decision", space: "collie", folder: dir, state: "running", status: "needs", needs: "question", started_at: 1 },
    ], { runningOnce: true });
    seedList(scratchRoot(dir), dir, {
      prefix: "T", next: 8,
      tasks: [{ id: 7, title: "Needs a decision", space: "collie", state: "running", status: "needs", needs: "question", started_at: 1, created_at: 1 }],
    });
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
      workspaces: { collie: { folder: dir } },
      decide: judge(() => reviewSpawn({ kind: "mr", id: "mr!94" })),
    });
    await service.inboxAdopt({ space: "collie", task_ref: "T-7", title: "Needs a decision", object: { kind: "mr", id: "mr!94" } });

    const result = await service.chatTurn({ space: "collie", turn_id: "turn-gate-switch", message: "Review mr!94" });
    expect(result.request).toBeNull();
    const continuation = service.ledger.decisions.find((decision) =>
      decision.decided_by === "system" && decision.actions.length === 0 && decision.run?.task_ref === "T-7");
    expect(continuation).toBeTruthy();
    expect(continuation?.why).toContain("T-7");
    expect(result.decision?.run?.task_ref).toBe("T-7");
    expect(agent.calls.filter((call) => call[0] === "switch").map((call) => call[1])).toEqual(["T-7"]);
    expect(agent.calls.filter((call) => call[0] === "start")).toEqual([]);
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });

  test("a structured continuation on a needs-you Task retries through switch without a second Decision", async () => {
    const dir = scratch();
    const agent = taskRunner([
      { ref: "T-9", title: "Needs a decision", space: "collie", folder: dir, state: "running", status: "needs", needs: "question", started_at: 1 },
    ], { runningOnce: true, failSwitchOnce: true });
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
      workspaces: { collie: { folder: dir } },
      decide: judge(() => questionAsk("Continue T-9?", { task_ref: "T-9" })),
    });
    const asked = await service.chatTurn({ space: "collie", turn_id: "turn-t9-retry", message: "What next?" });
    const requestId = asked.request!.id;

    await expect(service.reply({
      request_id: requestId, option: "continue:T-9", message: "", turn_id: "turn-t9-retry-answer",
    })).rejects.toThrow("switch failed for T-9");
    const continuations = () => service.ledger.decisions.filter((decision) =>
      decision.decided_by === "system" && decision.actions.length === 0 && decision.run?.task_ref === "T-9");
    expect(continuations()).toHaveLength(1);

    const replied = await service.reply({
      request_id: requestId, option: "continue:T-9", message: "", turn_id: "turn-t9-retry-answer",
    });
    expect(replied.result).not.toBeNull();
    expect(continuations()).toHaveLength(1);
    expect(agent.calls.filter((call) => call[0] === "switch").map((call) => call[1])).toEqual(["T-9", "T-9"]);
    expect(agent.calls.filter((call) => call[0] === "start")).toEqual([]);
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });

  test("a start refusal on a live agent falls back to switch", async () => {
    const dir = scratch();
    const agent = taskRunner([
      { ref: "T-6", title: "Waiting for attention", space: "collie", folder: dir, state: "running", status: "needs", needs: "attention", started_at: 1 },
    ], { runningOnce: true, live: ["T-6"] });
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
      workspaces: { collie: { folder: dir } },
      decide: judge(() => questionAsk("Continue T-6?", { task_ref: "T-6" })),
    });
    const asked = await service.chatTurn({ space: "collie", turn_id: "turn-t6-fallback", message: "What next?" });
    const replied = await service.reply({
      request_id: asked.request!.id, option: "continue:T-6", message: "", turn_id: "turn-t6-fallback-answer",
    });
    expect(replied.result).not.toBeNull();
    expect(agent.calls.filter((call) => call[0] === "start").map((call) => call[1])).toEqual(["T-6"]);
    expect(agent.calls.filter((call) => call[0] === "switch").map((call) => call[1])).toEqual(["T-6"]);
    expect(service.ledger.decisions.some((decision) =>
      decision.decided_by === "system" && decision.actions.length === 0 && decision.run?.task_ref === "T-6")).toBe(true);
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });

  test("a structured continuation retries start on a ready Task after a failed start", async () => {
    const dir = scratch();
    const agent = taskRunner([
      { ref: "T-10", title: "Ready again", space: "collie", folder: dir, state: "ready", started_at: 1, ready_at: 1 },
    ], { failStartOnce: true });
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
      workspaces: { collie: { folder: dir } },
      decide: judge(() => questionAsk("Continue T-10?", { task_ref: "T-10" })),
    });
    const asked = await service.chatTurn({ space: "collie", turn_id: "turn-t10-retry", message: "What next?" });
    const requestId = asked.request!.id;

    await expect(service.reply({
      request_id: requestId, option: "continue:T-10", message: "", turn_id: "turn-t10-retry-answer",
    })).rejects.toThrow("start failed for T-10");
    expect(agent.calls.filter((call) => call[0] === "start").map((call) => call[1])).toEqual(["T-10"]);
    expect(agent.tasks.get("T-10")?.state).toBe("ready");

    const replied = await service.reply({
      request_id: requestId, option: "continue:T-10", message: "", turn_id: "turn-t10-retry-answer",
    });
    expect(replied.result).not.toBeNull();
    expect(agent.calls.filter((call) => call[0] === "start").map((call) => call[1])).toEqual(["T-10", "T-10"]);
    expect(agent.tasks.get("T-10")?.state).toBe("ready");
    const continuation = service.ledger.decisions.find((decision) =>
      decision.decided_by === "system" && decision.actions.length === 0 && decision.run?.task_ref === "T-10");
    expect(service.ledger.receipts.at(-1)?.decision_ref).toBe(continuation?.id);
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });

  test("a structured continuation retries switch on a needs-attention Task after a failed switch", async () => {
    const dir = scratch();
    const agent = taskRunner([
      { ref: "T-11", title: "Waiting for attention", space: "collie", folder: dir, state: "running", status: "needs", needs: "attention", started_at: 1 },
    ], { runningOnce: true, failSwitchOnce: true, live: ["T-11"] });
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
      workspaces: { collie: { folder: dir } },
      decide: judge(() => questionAsk("Continue T-11?", { task_ref: "T-11" })),
    });
    const asked = await service.chatTurn({ space: "collie", turn_id: "turn-t11-retry", message: "What next?" });
    const requestId = asked.request!.id;

    await expect(service.reply({
      request_id: requestId, option: "continue:T-11", message: "", turn_id: "turn-t11-retry-answer",
    })).rejects.toThrow("switch failed for T-11");
    expect(agent.calls.filter((call) => call[0] === "switch").map((call) => call[1])).toEqual(["T-11"]);
    expect(agent.tasks.get("T-11")?.state).toBe("running");

    const replied = await service.reply({
      request_id: requestId, option: "continue:T-11", message: "", turn_id: "turn-t11-retry-answer",
    });
    expect(replied.result).not.toBeNull();
    expect(agent.calls.filter((call) => call[0] === "switch").map((call) => call[1])).toEqual(["T-11", "T-11"]);
    expect(agent.tasks.get("T-11")?.state).toBe("ready");
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });

  test("a continuation retry waits for the agent it already started instead of switching again", async () => {
    const dir = scratch();
    const agent = taskRunner([
      { ref: "T-12", title: "Needs a decision", space: "collie", folder: dir, state: "running", status: "needs", needs: "question", started_at: 1 },
    ], { runningOnce: true, failShowOnce: true });
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
      workspaces: { collie: { folder: dir } },
      decide: judge(() => questionAsk("Continue T-12?", { task_ref: "T-12" })),
    });
    const asked = await service.chatTurn({ space: "collie", turn_id: "turn-t12-retry", message: "What next?" });
    const requestId = asked.request!.id;

    await expect(service.reply({
      request_id: requestId, option: "continue:T-12", message: "", turn_id: "turn-t12-retry-answer",
    })).rejects.toThrow("show failed for T-12");
    expect(agent.calls.filter((call) => call[0] === "switch").map((call) => call[1])).toEqual(["T-12"]);

    const replied = await service.reply({
      request_id: requestId, option: "continue:T-12", message: "", turn_id: "turn-t12-retry-answer",
    });
    expect(replied.result).not.toBeNull();
    expect(agent.calls.filter((call) => call[0] === "switch").map((call) => call[1])).toEqual(["T-12"]);
    expect(agent.tasks.get("T-12")?.state).toBe("ready");
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });

  test("a retried reply whose continuation Decision was never written writes it now", async () => {
    const dir = scratch();
    const { agent, service, asked } = await twoBoundTasks(dir, "mr!99");
    const requestId = asked.request!.id;
    service.ledger.append("input", {
      ...structuredClone(event),
      id: "msg_crash00000001", key: "human:reply:turn-crash-before-decision", source: "human", type: "human.reply",
      object: { kind: "task", id: "T-2" },
      reply: {
        request_id: requestId, task_ref: "T-2", receipt_ref: null, option: "continue:T-2",
        message: "", turn_id: "turn-crash-before-decision", snooze_until: null,
      },
      space_candidates: ["collie"], received_at: "2026-12-03T10:06:00Z",
    });
    const replied = await service.reply({
      request_id: requestId, option: "continue:T-2", message: "", turn_id: "turn-crash-before-decision",
    });
    expect(replied.result).not.toBeNull();
    const continuations = service.ledger.decisions.filter((decision) =>
      decision.decided_by === "system" && decision.actions.length === 0 && decision.run?.task_ref === "T-2");
    expect(continuations).toHaveLength(1);
    expect(agent.calls.filter((call) => call[0] === "start").map((call) => call[1])).toContain("T-2");
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });

  test("a record_only structured answer writes no continuation Decision and runs nothing", async () => {
    const dir = scratch();
    const { agent, service, asked } = await twoBoundTasks(dir, "mr!98");
    const requestId = asked.request!.id;
    const decisions = service.ledger.decisions.length;

    const recorded = await service.reply({
      request_id: requestId, option: "continue:T-2", message: "", record_only: true, turn_id: "turn-record-only",
    });
    expect(recorded.reply.reply).toMatchObject({ request_id: requestId, option: "continue:T-2", task_ref: "T-2" });
    expect(service.ledger.decisions.length).toBe(decisions);
    expect(agent.calls.filter((call) => call[0] === "start" || call[0] === "switch")).toEqual([]);
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });

  test("an independent question has no task_ref and leaves Inbox after a structured answer", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      decide: judge(() => questionAsk("Which branch?")),
    });
    const asked = await service.chatTurn({ space: "collie", turn_id: "turn-independent", message: "Which branch?" });
    const ask = askOf(asked.request)!;
    expect(ask).toMatchObject({ kind: "question", task_ref: null, context_ref: null });
    expect((await service.inboxSnapshot()).requests.map((item: Json) => item.request_id)).toEqual([asked.request!.id]);
    expect(questionChoices(null, null).map((choice: Json) => choice.option)).toEqual(["answer"]);

    await expect(service.reply({
      request_id: asked.request!.id, option: "accept", message: "", turn_id: "turn-independent-accept",
    })).rejects.toThrow("accept requires receipt_ref");
    expect((await service.inboxSnapshot()).requests.map((item: Json) => item.request_id)).toEqual([asked.request!.id]);

    // A comment is a human message only: the independent question stays pending.
    await service.reply({
      request_id: asked.request!.id, message: "still thinking", turn_id: "turn-independent-comment",
    });
    expect((await service.inboxSnapshot()).requests.map((item: Json) => item.request_id)).toEqual([asked.request!.id]);

    const decisions = service.ledger.decisions.length;
    const replied = await service.reply({
      request_id: asked.request!.id, option: "answer", message: "main", turn_id: "turn-independent-answer",
    });
    expect(replied.result).toBeNull();
    expect(replied.reply.reply).toMatchObject({ request_id: asked.request!.id, option: "answer", message: "main" });
    expect(service.ledger.decisions.length).toBe(decisions);
    expect(service.ledger.decisions.every((decision) => decision.run?.task_ref == null)).toBe(true);
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });
});

describe("question lifecycle", () => {
  test("collie reply settles with an option in the same round, and a comment leaves the request pending", async () => {
    const dir = scratch();
    const { service, asked } = await twoBoundTasks(dir, "mr!95");
    const { base, server } = await serveApi(service);
    try {
      const requestId = asked.request!.id;
      const run = async (args: string[]) => {
        const child = Bun.spawn([
          process.execPath, new URL("../bin/collie", import.meta.url).pathname, "reply", "--state-dir", dir, ...args,
        ], { stdout: "pipe", stderr: "pipe", env: { ...process.env, COLLIE_API_URL: base } });
        const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
        expect([exitCode, stderr]).toEqual([0, ""]);
        return JSON.parse(stdout);
      };

      const commented = await run([
        "--request-id", requestId, "--message", "Let me look", "--comment", "--turn-id", "turn-cli-comment",
      ]);
      expect(commented.reply.reply).toMatchObject({ request_id: requestId, option: null, message: "Let me look" });
      expect((await service.inboxSnapshot()).requests.map((item: Json) => item.request_id)).toEqual([requestId]);

      const settled = await run([
        "--request-id", requestId, "--option", "continue:T-2", "--turn-id", "turn-cli-continue",
      ]);
      expect(settled.reply.reply.option).toBe("continue:T-2");
      expect((await service.inboxSnapshot()).requests).toEqual([]);
    } finally {
      server.close();
    }
  });

  test("bound Tasks done makes the question moot; only the last candidate ends it", async () => {
    const dir = scratch();
    const { service, asked } = await twoBoundTasks(dir, "mr!93");
    const requestId = asked.request!.id;

    await service.reply({ task_ref: "T-1", option: "archive", message: "", turn_id: "turn-done-t1" });
    let inbox = await service.inboxSnapshot();
    expect(inbox.requests.map((item: Json) => item.request_id)).toEqual([requestId]);

    await service.reply({ task_ref: "T-2", option: "archive", message: "", turn_id: "turn-done-t2" });
    inbox = await service.inboxSnapshot();
    expect(inbox.requests).toEqual([]);
    expect(inbox.moot_requests.map((item: Json) => item.request_id)).toEqual([requestId]);
    expect(inbox.moot_requests[0].status).toBe("moot");

    // A late answer is history only: no continuation, no Task start, and the row stays moot.
    const decisions = service.ledger.decisions.length;
    await service.reply({ request_id: requestId, option: "continue:T-1", message: "", turn_id: "turn-late-t1" });
    expect(service.ledger.decisions.length).toBe(decisions);
    const after = await service.inboxSnapshot();
    expect(after.requests).toEqual([]);
    expect(after.moot_requests.map((item: Json) => item.request_id)).toEqual([requestId]);
  });

  test("a closed object makes its question moot even when no Task is done", async () => {
    const dir = scratch();
    const { service, asked } = await twoBoundTasks(dir, "mr!93");
    const requestId = asked.request!.id;
    service.ledger.append("input", {
      ...structuredClone(event),
      id: "ev_closed0000001", key: "mr!93@closed", source: "gitlab",
      object: { kind: "mr", id: "mr!93", url: event.object.url },
      state: "closed", revision: { kind: "git", value: "closed" },
      space_candidates: ["collie"], received_at: "2026-12-03T10:05:00Z",
    });

    const inbox = await service.inboxSnapshot();
    expect(inbox.requests).toEqual([]);
    expect(inbox.moot_requests.map((item: Json) => item.request_id)).toEqual([requestId]);
    const decisions = service.ledger.decisions.length;
    await service.reply({ request_id: requestId, option: "continue:T-1", message: "", turn_id: "turn-late-closed" });
    expect(service.ledger.decisions.length).toBe(decisions);
    const after = await service.inboxSnapshot();
    expect(after.requests).toEqual([]);
    expect(after.moot_requests.map((item: Json) => item.request_id)).toEqual([requestId]);
  });

  test("a merged Delivery for the same object makes its question moot", async () => {
    const dir = scratch();
    const { service, asked } = await twoBoundTasks(dir, "mr!94");
    const requestId = asked.request!.id;
    service.ledger.append("decision", {
      id: "dc_merge0000001", key: "gitlab:mr!94@merge", space: "collie", origin: "event",
      input_ref: null, why: "merge the MR", decided_by: "assistant", decided_at: "2026-12-03T10:04:00Z",
      occurrence: { object_key: "mr:mr!94", kind: "mr", round: 1, hops: 0 },
      actions: [{ kind: "emit_command", risk_tags: [], egress: { target: "gitlab", op: "merge", payload_ref: "/tmp/merge.md" } }],
      risk: { tags: [], requires_approval: false }, run: { kind: "build", task_ref: null },
    });
    service.ledger.append("delivery", {
      id: "dl_merge0000001", decision_ref: "dc_merge0000001", delivered_at: "2026-12-03T10:06:00Z",
      origin: "collie delivery", target: "gitlab", op: "merge", outcome: "merged", external_id: "merge-1",
    });

    const inbox = await service.inboxSnapshot();
    expect(inbox.requests).toEqual([]);
    expect(inbox.moot_requests.map((item: Json) => item.request_id)).toEqual([requestId]);
  });

  test("a task-scoped question without context is moot when its Task's object closes", async () => {
    const dir = scratch();
    const agent = taskRunner([
      { ref: "T-9", title: "Needs a decision", space: "collie", folder: dir, state: "running", status: "needs", needs: "question", started_at: 1 },
    ]);
    seedList(scratchRoot(dir), dir, {
      prefix: "T", next: 10,
      tasks: [{ id: 9, title: "Needs a decision", space: "collie", state: "running", status: "needs", needs: "question", started_at: 1, created_at: 1 }],
    });
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
      workspaces: { collie: { folder: dir } },
      decide: judge(() => questionAsk("Continue T-9?", { task_ref: "T-9" })),
    });
    await service.inboxAdopt({ space: "collie", task_ref: "T-9", title: "Needs a decision", object: { kind: "mr", id: "mr!97" } });
    const asked = await service.chatTurn({ space: "collie", turn_id: "turn-t9-question", message: "What next?" });
    expect(askOf(asked.request)).toMatchObject({ kind: "question", task_ref: "T-9", context_ref: null });
    const requestId = asked.request!.id;
    expect((await service.inboxSnapshot()).requests.map((item: Json) => item.request_id)).toEqual([requestId]);

    service.ledger.append("input", {
      ...structuredClone(event),
      id: "ev_closed0000097", key: "mr!97@closed", source: "gitlab",
      object: { kind: "mr", id: "mr!97", url: event.object.url },
      state: "closed", revision: { kind: "git", value: "closed" },
      space_candidates: ["collie"], received_at: "2026-12-03T10:05:00Z",
    });
    const inbox = await service.inboxSnapshot();
    expect(inbox.requests).toEqual([]);
    expect(inbox.moot_requests.map((item: Json) => item.request_id)).toEqual([requestId]);
  });

  test("selecting a candidate whose Task already ended is refused without settling the Request", async () => {
    const dir = scratch();
    const { agent, service, asked } = await twoBoundTasks(dir, "mr!96");
    const requestId = asked.request!.id;
    agent.tasks.set("T-1", { ...agent.tasks.get("T-1")!, state: "done", done_at: Date.now() });

    const decisions = service.ledger.decisions.length;
    await expect(service.reply({
      request_id: requestId, option: "continue:T-1", message: "", turn_id: "turn-stale-candidate",
    })).rejects.toThrow("cannot continue T-1: task is done");
    expect(service.ledger.inputs.some((input) => input.reply?.turn_id === "turn-stale-candidate")).toBe(false);
    expect(service.ledger.decisions.length).toBe(decisions);
    expect((await service.inboxSnapshot()).requests.map((item: Json) => item.request_id)).toEqual([requestId]);

    // The same turn id can now answer with an active candidate: the refused attempt recorded nothing.
    const replied = await service.reply({
      request_id: requestId, option: "continue:T-2", message: "", turn_id: "turn-stale-candidate",
    });
    expect(replied.result).not.toBeNull();
    expect(service.ledger.decisions.some((decision) =>
      decision.decided_by === "system" && decision.run?.task_ref === "T-2")).toBe(true);
    expect(agent.calls.filter((call) => call[0] === "start").map((call) => call[1])).toContain("T-2");
    expect((await service.inboxSnapshot()).requests).toEqual([]);
  });

  test("an independent event question is moot in the projection once its object closes", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      decide: judge(() => questionAsk("How should this be handled?")),
    });
    const [asked] = await service.process(event);
    const requestId = asked.request!.id;
    expect(askOf(asked.request)).toMatchObject({ kind: "question", task_ref: null, context_ref: null });
    expect((await service.inboxSnapshot()).requests.map((item: Json) => item.request_id)).toEqual([requestId]);

    service.ledger.append("input", {
      ...structuredClone(event),
      id: "ev_closed0000098", key: "mr!93@closed-independent", source: "gitlab",
      object: { kind: "mr", id: "mr!93", url: event.object.url },
      state: "closed", revision: { kind: "git", value: "closed" },
      space_candidates: ["collie"], received_at: "2026-12-03T10:05:00Z",
    });
    const inbox = await service.inboxSnapshot();
    expect(inbox.requests).toEqual([]);
    expect(inbox.moot_requests.map((item: Json) => item.request_id)).toEqual([requestId]);
    expect(service.ledger.pendingAsks("2026-12-03T00:00:00Z")).toEqual([]);
  });

  test("a task-scoped question answered with drop is settled, not moot", async () => {
    const dir = scratch();
    const agent = taskRunner([
      { ref: "T-9", title: "Needs a decision", space: "collie", folder: dir, state: "running", status: "needs", needs: "question", started_at: 1 },
    ], { runningOnce: true });
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
      workspaces: { collie: { folder: dir } },
      decide: judge(() => questionAsk("Continue T-9?", { task_ref: "T-9" })),
    });
    const asked = await service.chatTurn({ space: "collie", turn_id: "turn-t9-drop", message: "What next?" });
    const requestId = asked.request!.id;
    await service.reply({ request_id: requestId, option: "drop", message: "", turn_id: "turn-t9-drop-answer" });
    const inbox = await service.inboxSnapshot();
    expect(inbox.requests).toEqual([]);
    expect(inbox.moot_requests).toEqual([]);
    expect(inbox.tasks.find((task: Json) => task.ref === "T-9")?.state).toBe("done");
  });

  test("a known active Task is not mooted by a historical closing reply", async () => {
    const dir = scratch();
    const agent = taskRunner([
      { ref: "T-9", title: "Needs a decision", space: "collie", folder: dir, state: "running", status: "needs", needs: "question", started_at: 1 },
    ], { runningOnce: true });
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: agent.run, sleep: async () => {}, pollIntervalMs: 1, maxPolls: 6 },
      workspaces: { collie: { folder: dir } },
      decide: judge(() => questionAsk("Continue T-9?", { task_ref: "T-9" })),
    });
    const asked = await service.chatTurn({ space: "collie", turn_id: "turn-t9-active", message: "What next?" });
    const requestId = asked.request!.id;
    // A closing reply persisted before its Task command failed: the Task is still running, so the
    // question must remain pending.
    service.ledger.append("input", {
      ...structuredClone(event),
      id: "msg_close00000001", key: "human:task-close-t9", source: "human", type: "human.reply",
      object: { kind: "task", id: "T-9" },
      reply: { request_id: null, task_ref: "T-9", receipt_ref: null, option: "archive", message: "", turn_id: "turn-failed-close", snooze_until: null },
      space_candidates: ["collie"], received_at: "2026-12-03T10:06:00Z",
    });
    const inbox = await service.inboxSnapshot();
    expect(inbox.requests.map((item: Json) => item.request_id)).toEqual([requestId]);
    expect(inbox.moot_requests).toEqual([]);
    expect(inbox.tasks.find((task: Json) => task.ref === "T-9")?.state).toBe("running");
  });

  test("a hops-overflow system question moots when its object closes", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      decide: judge(() => ({ decision: null, request: null, message: null })),
    });
    const [asked] = await service.process({ ...structuredClone(event), id: "ev_hops00000009", hops: 9 });
    const requestId = asked.request!.id;
    expect(askOf(asked.request)).toMatchObject({ kind: "question", task_ref: null, context_ref: null });
    expect(asked.request!.input_ref).toBe("ev_hops00000009");
    expect((await service.inboxSnapshot()).requests.map((item: Json) => item.request_id)).toEqual([requestId]);

    service.ledger.append("input", {
      ...structuredClone(event),
      id: "ev_closed0000099", key: "mr!93@closed-hops", source: "gitlab",
      object: { kind: "mr", id: "mr!93", url: event.object.url },
      state: "closed", revision: { kind: "git", value: "closed" },
      space_candidates: ["collie"], received_at: "2026-12-03T10:05:00Z",
    });
    const inbox = await service.inboxSnapshot();
    expect(inbox.requests).toEqual([]);
    expect(inbox.moot_requests.map((item: Json) => item.request_id)).toEqual([requestId]);
  });
});
