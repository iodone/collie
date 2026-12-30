import { afterEach, describe, expect, test } from "bun:test";
import { openStateDb } from "../plugins/state/db.ts";
import { readPassState } from "../plugins/state/pass-state.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { settingsFor, settingsLayers } from "../kernel/settings.ts";
import { askOf } from "../protocol/invariants.mjs";
import { judge } from "./support/judge.ts";

const event = await Bun.file(new URL("../protocol/fixtures/input.json", import.meta.url)).json();
const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const receiptFixture = await Bun.file(new URL("../protocol/fixtures/receipt.json", import.meta.url)).json();
const paths: string[] = [];
type Json = Record<string, any>;
const scratch = () => { const path = mkdtempSync(join(tmpdir(), "collie-service-")); paths.push(path); return path; };
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });

const noop = (taskRef: string | null = null) => ({
  decision: { why: "No execution needed", actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: taskRef } },
  request: null,
  message: null,
});
const spawn = () => ({
  decision: {
    why: "MR update needs a worker",
    actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
      title: event.title, brief_ref: "/tmp/original-brief.md", base: "current", access: "edit",
      repodir: null, acceptance: ["改动已提交"], proof_required: ["commit:*"],
    } }],
    run: { kind: "build", task_ref: null },
  },
  request: null,
  message: null,
});
const question = (prompt: string, extra: Record<string, unknown> = {}) => ({
  decision: null,
  request: {
    kind: "question", prompt, context_ref: null, task_ref: null, receipt_ref: null,
    action_ref: null, supersedes_ref: null, ...extra,
  },
  message: null,
});

function worker() {
  const calls: string[][] = [];
  let task: Record<string, any> | null = null;
  let round = 0;
  const run = async (args: string[]) => {
    if (args[0] !== "list") calls.push([...args]);
    if (args[0] === "add") {
      task = { ref: "HAT-42", title: args[1], space: "collie", folder: "/repo/collie", state: "todo", started_at: 1 };
      return task;
    }
    if (args[0] === "start") {
      task = { ...task!, state: "running" };
      return task;
    }
    if (args[0] === "show") {
      round += 1;
      return {
        ...task!, state: "ready", ready_at: round + 1,
        evidence: {
          summary: `round ${round} ready`, details: "proof details", commits: { list: [["abc1234", "work"]] },
          proof: { id: `proof-${round}`, title: "tests passed" },
        },
      };
    }
    if (args[0] === "accept" || args[0] === "done") {
      task = { ...task!, state: "done" };
      return task;
    }
    if (args[0] === "list") return task ? [{ folder: task.folder, tasks: [task] }] : [];
    return { ok: true };
  };
  return { calls, run };
}

function receiptFor(decision: Record<string, any>, id = "rc_ready0000001", advanced = true) {
  return {
    ...structuredClone(receiptFixture), id, decision_ref: decision.id,
    task: { ...receiptFixture.task, id: decision.run.task_ref, space: decision.space },
    progress: { ...receiptFixture.progress, advanced, verdict: advanced ? "advanced" : "unchanged" },
  };
}

/** What is waiting to be told, by id: the rows the Inbox takes. */
function notifications(dir: string): string[] {
  const db = openStateDb(dir);
  try { return (db.query("SELECT id FROM notifications ORDER BY id").all() as { id: string }[]).map((row) => row.id); } finally { db.close(); }
}

function expectImmutableDecisions(service: CollieService): void {
  for (const decision of service.ledger.history("decision")) {
    for (const field of ["state", "settled", "card", "human_boundary", "decision_ref", "receipt_ref", "assistant_ref"]) {
      expect(decision).not.toHaveProperty(field);
    }
  }
}

describe("AssistantResult service cutover", () => {
  test("an independent Question persists without a Decision and is the only active queue item", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      decide: () => question("Which branch should receive this change?"),
    });
    const [result] = await service.process(event);
    expect(result.decision).toBeNull();
    expect(askOf(result.request)).toMatchObject({ kind: "question", prompt: "Which branch should receive this change?" });
    expect(service.ledger.decisions.filter((item) => !askOf(item))).toEqual([]);
    expect(service.ledger.asks).toHaveLength(1);
    expect(await service.inboxSnapshot()).toMatchObject({
      tasks: [], decisions: [], requests: [{ request_id: result.request!.id }],
    });
    expect(notifications(dir)).toEqual([result.request!.id]);
  });

  test("a Chat turn that needs no action stays Chat-only, and a retried turn is idempotent", async () => {
    const dir = scratch();
    const chatOnly = { decision: null, request: null, message: "Explanation only" };
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] }, decide: () => chatOnly });
    const input = { space: "collie", turn_id: "turn-chat-only", message: "这条泳道为什么开着？" };
    const first = await service.chatTurn(input);
    const second = await service.chatTurn(input);
    const restarted = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] }, decide: () => chatOnly });
    const third = await restarted.chatTurn(input);
    expect(first).toEqual(chatOnly);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(service.ledger.decisions.filter((item) => !askOf(item))).toEqual([]);
    expect(service.ledger.asks).toEqual([]);
    expect(service.ledger.inputs).toHaveLength(1);
    expect(notifications(dir)).toEqual([]);
  });

  test("pending invocation and noop never create active Work or notifications", async () => {
    const dir = scratch();
    const gate = Promise.withResolvers<any>();
    const started = Promise.withResolvers<void>();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      decide: () => { started.resolve(); return gate.promise; },
    });
    const processing = service.process(event);
    await started.promise;
    expect(await service.inboxSnapshot()).toMatchObject({ tasks: [], decisions: [], requests: [] });
    expect(notifications(dir)).toEqual([]);
    gate.resolve(noop());
    const [result] = await processing;
    expect(result.decision?.actions[0].kind).toBe("noop");
    expect(service.ledger.decisions.filter((item) => !askOf(item))).toHaveLength(1);
    expect(await service.inboxSnapshot()).toMatchObject({ tasks: [], decisions: [], requests: [] });
    expect(notifications(dir)).toEqual([]);
    expectImmutableDecisions(service);
  });

  test("invocation failure writes no waiting Decision or notification and retries the source Event", async () => {
    const dir = scratch();
    let fail = true;
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      decide: () => { if (fail) throw new Error("assistant unavailable"); return noop(); },
    });
    await expect(service.process(event)).rejects.toThrow("assistant unavailable");
    expect(service.ledger.decisions.filter((item) => !askOf(item))).toEqual([]);
    expect(service.ledger.asks).toEqual([]);
    expect(notifications(dir)).toEqual([]);
    fail = false;
    const retried = await service.retryMessage(event.id);
    expect(retried.decision?.actions[0].kind).toBe("noop");
    expect(service.ledger.decisions.filter((item) => !askOf(item))).toHaveLength(1);
    expect(notifications(dir)).toEqual([]);
  });

  test("a failed assistant judgment closes its lane as owed so a later tick retries", async () => {
    const dir = scratch();
    let now = Date.parse("2026-01-02T03:04:05Z");
    let calls = 0;
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      now: () => new Date(now),
      decide: () => {
        calls += 1;
        if (calls === 1) throw new Error("assistant timed out after 50ms");
        return noop();
      },
    });
    await expect(service.process(event)).rejects.toThrow("timed out");
    now += 6 * 60 * 1000;
    expect(await service.tickTasks()).toMatchObject({ rejudged: 1 });
    expect(calls).toBe(2);
    expect(service.ledger.decisions.filter((item) => !askOf(item))).toHaveLength(1);
  });

  test("spawn persists an immutable original plus a new atomic Task-binding continuation", async () => {
    const dir = scratch();
    const agent = worker();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run },
      workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.source === "collie" ? noop("HAT-42") : spawn(),
    });
    const [result] = await service.process(event);
    const original = service.ledger.decisions.find((decision) => decision.actions.some((action) => action.kind === "spawn_task"))!;
    const binding = service.ledger.decisions.find((decision) => decision.supersedes_ref === original.id)!;
    expect(original.run.task_ref).toBeNull();
    expect(original.actions[0].spawn.brief_ref).toBe("/tmp/original-brief.md");
    expect(binding).toMatchObject({ run: { task_ref: "HAT-42" }, supersedes_ref: original.id });
    expect(binding.id).not.toBe(original.id);
    expect(service.ledger.receipts[0].decision_ref).toBe(binding.id);
    expect(result.decision?.run.task_ref).toBe("HAT-42");
    expect(new Set(service.ledger.decisions.map((decision) => decision.id)).size).toBe(service.ledger.decisions.length);
    expect(agent.calls.map((call) => call[0])).toEqual(["add", "start", "show"]);
    expect(notifications(dir)).toEqual([binding.id]);
    expectImmutableDecisions(service);
  });

  test("headless runner unwraps its AssistantResult envelope", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      assistant: {
        settings: { everywhere: { assistant: { cli: "codex" } } },
        run: async () => JSON.stringify(question("Runner question")),
      },
    });
    const [result] = await service.process(event);
    expect(result.decision).toBeNull();
    expect(askOf(result.request)?.prompt).toBe("Runner question");
    expect(service.ledger.asks).toHaveLength(1);
  });

  test("an event with no Space is refused, and the person is told which event it was", () => {
    const dir = scratch();
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] } });

    expect(() => service.intake({
      native_id: "evt-77", event: "note.created", source: "gitlab", subject: "olap/materialize!113", payload: {},
    })).toThrow("generic intake requires space or space_candidates");

    expect(notifications(dir)).toHaveLength(1);
    const db = openStateDb(dir);
    const note = JSON.parse((db.query("SELECT data FROM notifications LIMIT 1").get() as { data: string }).data) as { title: string; body: string };
    db.close();
    expect(note.title).toBe("事件没有 space 归属");
    expect(note.body).toContain("olap/materialize!113");

    // The same event again says nothing new; an event that names its Space needs no notice.
    expect(() => service.intake({
      native_id: "evt-77", event: "note.created", source: "gitlab", subject: "olap/materialize!113", payload: {},
    })).toThrow("generic intake requires space or space_candidates");
    expect(notifications(dir)).toHaveLength(1);
  });

  test("guarded spawn waits for current Approval then executes only that original action", async () => {
    const dir = scratch();
    const agent = worker();
    const briefs: string[] = [];
    const run = async (args: string[]) => {
      if (args[0] === "add") briefs.push(args[args.indexOf("--prompt") + 1] ?? "");
      return agent.run(args);
    };
    const guardedSpawn = () => {
      const result = spawn();
      result.decision.actions[0].spawn.access = "full";
      return result;
    };
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.source === "collie" ? noop("HAT-42") : guardedSpawn(),
    });
    const [pending] = await service.process(event);
    expect(askOf(pending.request)?.kind).toBe("approval");
    expect(pending.decision?.risk.requires_approval).toBe(true);
    expect(agent.calls).toEqual([]);
    expect(service.ledger.decisions.filter((item) => !askOf(item))).toHaveLength(1);
    expect(notifications(dir)).toEqual([pending.request!.id]);

    const approved = await service.reply({
      request_id: pending.request!.id, option: "accept", message: "", turn_id: "turn-spawn-approval",
    });
    expect(approved.result?.decision?.run.task_ref).toBe("HAT-42");
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toContain(event.data_ref);
    expect(briefs[0]).toContain(event.type);
    expect(briefs[0]).not.toContain("turn-spawn-approval");
    expect(agent.calls.filter((call) => call[0] === "add")).toHaveLength(1);
    expect(agent.calls.filter((call) => call[0] === "start")).toHaveLength(1);
    expect(service.ledger.decisions[0].run.task_ref).toBeNull();
    expect(service.ledger.receipts[0].decision_ref).not.toBe(pending.decision!.id);
  });

  test("a Assistant start runs a Task in the repository directory the Decision names, not the Space root", async () => {
    const dir = scratch();
    const root = join(dir, "space");
    const project = join(root, "projects", "collie");
    mkdirSync(project, { recursive: true });
    const calls: string[][] = [];
    const task = { ref: "COLL2-1", id: 1, title: "Settings", space: "collie", folder: project, state: "running", started_at: 1 };
    // The adapter answers like the real one: a folder's store knows only its own prefix.
    const run = async (args: string[]) => {
      calls.push([...args]);
      const folder = args.includes("--folder") ? args[args.indexOf("--folder") + 1] : root;
      // Nothing has listed this Task yet, so the service's own cache is cold for it.
      if (args[0] === "list") return [{ folder: project, tasks: [] }];
      if (["show", "start"].includes(args[0])) {
        if (folder !== project) throw new Error(`${args[1]} isn't a task in ${folder} (its tasks are SW-n).`);
        if (args[0] === "show") {
          return { ...task, state: "ready", ready_at: 2, evidence: {
            summary: "ready", details: "tested", commits: { list: [["abc1234", "work"]] }, proof: { id: "proof-1", title: "tests passed" },
          } };
        }
        return { ...task, state: "running" };
      }
      return {};
    };
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run },
      workspaces: { collie: { folder: root } },
      runtime: { run: async () => "{}" },
      // A Decision that names the Space and the folder the Task lives in, and no action of its
      // own: the service starts the Task the Decision already points at.
      decide: () => ({
        decision: { why: "Start the adopted task", repodir: project, actions: [], run: { kind: "build", task_ref: "COLL2-1" } },
        request: null, message: null,
      }),
    });

    // A person starts the Task a Decision already points at; an event would start a new round.
    await service.chatTurn({ space: "collie", repodir: project, turn_id: "turn-start-adopted", message: "start it" });

    const start = calls.find((call) => call[0] === "start")!;
    expect(start[start.indexOf("--folder") + 1]).toBe(project);
    // The ready Receipt that follows closes the Task's agents in the store that holds it; with no
    // task store here there is nothing to close, and no task layer verb is run for it.
    expect(calls.some((call) => call[0] === "release")).toBe(false);
  });

  test("noop supersession remains history and never restarts its Task", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    let supersedes: string | null = null;
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => { if (args[0] !== "list") calls.push([...args]); return args[0] === "list" ? [] : { ref: "TASK-7" }; } },
      decide: judge(() => ({ decision: { why: "No further execution", actions: [{ kind: "noop", risk_tags: [] }],
        run: { kind: "build", task_ref: "TASK-7" }, supersedes_ref: supersedes }, request: null, message: null })),
    });
    const adopted = await service.inboxAdopt({ space: "collie", task_ref: "TASK-7", title: "Existing task" });
    supersedes = adopted.decision_id;
    const result = await service.chatTurn({ space: "collie", turn_id: "turn-noop-continuation", message: "不用继续了" });
    expect(result.decision?.supersedes_ref).toBe(adopted.decision_id);
    expect(calls).toEqual([]);
  });

  test("approved priority remains metadata and does not restart or duplicate a Task", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    let supersedes: string | null = null;
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => { if (args[0] !== "list") calls.push([...args]); return args[0] === "list" ? [] : { ref: "TASK-7" }; } },
      decide: judge(() => ({ decision: { why: "Prioritize after approval", actions: [{ kind: "priority", risk_tags: ["product_direction"],
        priority: { target_task: "TASK-7", value: 1 } }], run: { kind: "build", task_ref: "TASK-7" },
        supersedes_ref: supersedes }, request: null, message: null })),
    });
    const adopted = await service.inboxAdopt({ space: "collie", task_ref: "TASK-7", title: "Existing task" });
    supersedes = adopted.decision_id;
    const pending = await service.chatTurn({ space: "collie", turn_id: "turn-priority", message: "先做这个" });
    expect(askOf(pending.request)?.kind).toBe("approval");
    expect(calls).toEqual([]);
    const approved = await service.reply({ request_id: pending.request!.id, option: "accept", message: "", turn_id: "turn-priority-accept" });
    expect(approved.result?.decision?.id).toBe(pending.decision!.id);
    expect(calls).toEqual([]);
    expect(service.ledger.decisions.filter((decision) => decision.run?.task_ref === "TASK-7" && decision.actions.some((action) => action.kind === "spawn_task"))).toEqual([]);
  });

  test("ordinary ready needs no Request; Accept writes a Reply and Task done without a Decision", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => {
        if (args[0] !== "list") calls.push([...args]);
        if (args[0] === "list") return [];
        return { ref: "ADOPT-1", state: args[0] === "accept" ? "done" : "ready" };
      } },
    });
    const adopted = await service.inboxAdopt({ space: "collie", task_ref: "ADOPT-1", title: "Ready delivery" });
    const linked = service.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
    const receipt = receiptFor(linked);
    const ready = await service.acceptReceipt(linked.id, receipt, "/repo/collie");
    expect(ready.request).toBeNull();
    expect(service.ledger.asks).toEqual([]);
    const before = service.ledger.history("decision").length;
    const accepted = await service.reply({
      task_ref: "ADOPT-1", receipt_ref: receipt.id, option: "accept", message: "", turn_id: "turn-accept-ready",
    });
    expect(accepted.reply).toMatchObject({ source: "human", reply: { option: "accept", task_ref: "ADOPT-1", receipt_ref: receipt.id } });
    expect(calls.at(-1)).toEqual(["accept", "ADOPT-1", "--folder", "/repo/collie", "--json", "--done-by", "human"]);
    expect(service.ledger.history("decision")).toHaveLength(before);
    expect(service.ledger.asks).toEqual([]);
    expect(service.inboxShow({ item: "ADOPT-1" })).toMatchObject({ task_ref: "ADOPT-1", task_state: "done" });
    expectImmutableDecisions(service);
  });

  test("duplicate and non-advancing ready Receipts do not close acceptance or rerun Assistant", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    let coordinated = 0;
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => { if (args[0] !== "list") calls.push([...args]); return args[0] === "list" ? [] : { ok: true }; } },
      decide: () => { coordinated += 1; return noop("ADOPT-1"); },
    });
    const adopted = await service.inboxAdopt({ space: "collie", task_ref: "ADOPT-1", title: "Ready delivery" });
    const linked = service.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
    const first = receiptFor(linked);
    await service.acceptReceipt(linked.id, first, "/repo/collie");
    const decisions = service.ledger.decisions.length;
    const judged = coordinated;
    await service.acceptReceipt(linked.id, first, "/repo/collie");
    const duplicate = receiptFor(linked, "rc_ready0000002", false);
    await service.acceptReceipt(linked.id, duplicate, "/repo/collie");
    expect(service.ledger.receipts).toHaveLength(1);
    expect(service.ledger.decisions).toHaveLength(decisions);
    // The adopt and the first Receipt were judged; a duplicate asks the judge nothing.
    expect(judged).toBe(2);
    expect(coordinated).toBe(judged);
    expect(calls.some((call) => call[0] === "accept" || call[0] === "done")).toBe(false);
    expect((await service.inboxSnapshot()).tasks[0].state).toBe("ready");
  });

  test("a different receipt for the same ready state is ignored after the Decision settles", async () => {
    const service = new CollieService({
      stateDir: scratch(), ruleset,
      agent: { run: async (args: string[]) => args[0] === "list" ? [] : { ok: true } },
      decide: () => noop("ADOPT-1"),
    });
    const adopted = await service.inboxAdopt({ space: "collie", task_ref: "ADOPT-1", title: "Ready delivery" });
    const linked = service.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
    const first = receiptFor(linked);
    await service.acceptReceipt(linked.id, first, "/repo/collie");
    const before = {
      receipts: service.ledger.receipts.length,
      decisions: service.ledger.decisions.length,
      messages: service.ledger.inputs.length,
    };
    const duplicate = receiptFor(linked, "rc_ready0000002");
    const result = await service.acceptReceipt(linked.id, duplicate, "/repo/collie");
    expect(result).toEqual({ decision: linked, request: null, message: null });
    expect(service.ledger.receipts).toHaveLength(before.receipts);
    expect(service.ledger.decisions).toHaveLength(before.decisions);
    expect(service.ledger.inputs).toHaveLength(before.messages);
  });

  test("a continuation reuses the Task and writes a new Decision without spawning", async () => {
    const dir = scratch();
    const agent = worker();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run },
      workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.source === "collie" ? noop("HAT-42") : spawn(),
    });
    await service.process(event);
    const binding = service.ledger.decisions.find((decision) => decision.run?.task_ref === "HAT-42" && decision.supersedes_ref)!;
    const continuationService = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run }, workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.reply ? {
        decision: { why: "Continue the same delivery", actions: [],
          run: { kind: "build", task_ref: "HAT-42" }, supersedes_ref: binding.id },
        request: null, message: null,
      } : noop("HAT-42"),
    });
    const beforeAdds = agent.calls.filter((call) => call[0] === "add").length;
    const replied = await continuationService.reply({ task_ref: "HAT-42", message: "Please revise it", turn_id: "turn-rework" });
    const continuation = continuationService.ledger.decisions.findLast((decision) => decision.supersedes_ref === binding.id)!;
    expect(continuation.id).not.toBe(binding.id);
    expect(continuation.run.task_ref).toBe("HAT-42");
    expect(replied.result).not.toBeNull();
    expect(continuationService.ledger.inputs.find((item) => item.id === replied.reply.id)?.reply)
      .toMatchObject({ turn_id: "turn-rework", task_ref: "HAT-42" });
    expect(agent.calls.filter((call) => call[0] === "add")).toHaveLength(beforeAdds);
    expect(agent.calls.filter((call) => call[0] === "start").at(-1)?.[1]).toBe("HAT-42");
    expect(continuationService.ledger.receipts.at(-1)?.decision_ref).toBe(continuation.id);
  });

  test("Task archive makes its bound Question moot; a late answer is history only", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => args[0] === "list" ? [] : { ref: "ADOPT-1", state: "done" } },
      decide: (job) => job.message.source === "collie"
        ? question("Should this become the permanent behavior?", { task_ref: "ADOPT-1", receipt_ref: "rc_ready0000001" })
        : noop("ADOPT-1"),
    });
    const adopted = await service.inboxAdopt({ space: "collie", task_ref: "ADOPT-1", title: "Ready delivery" });
    const linked = service.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
    await service.acceptReceipt(linked.id, receiptFor(linked), "/repo/collie");
    const request = service.ledger.asks[0];
    await service.reply({ task_ref: "ADOPT-1", option: "archive", message: "", turn_id: "turn-archive" });
    expect(service.inboxShow({ item: "ADOPT-1" }).task_state).toBe("done");
    expect(service.ledger.pendingAsks("2026-12-03T00:00:00Z")).toEqual([]);
    const moot = await service.inboxSnapshot();
    expect(moot.requests).toEqual([]);
    expect(moot.moot_requests.map((item) => item.request_id)).toEqual([request.id]);
    expect(moot.moot_requests[0].status).toBe("moot");

    // A late comment is history, and a late structured answer executes nothing and creates no Decision.
    const decisions = service.ledger.decisions.length;
    await service.reply({ request_id: request.id, message: "Yes", turn_id: "turn-answer" });
    const commented = await service.inboxSnapshot();
    expect(commented.requests).toEqual([]);
    expect(commented.moot_requests.map((item) => item.request_id)).toEqual([request.id]);
    await service.reply({ request_id: request.id, option: "continue:ADOPT-1", message: "", turn_id: "turn-late-option" });
    expect(service.ledger.decisions.length).toBe(decisions);
    const after = await service.inboxSnapshot();
    expect(after.requests).toEqual([]);
    expect(service.ledger.inputs.some((message) => message.reply?.turn_id === "turn-late-option")).toBe(true);
  });

  test("current Approval plus exact final accept writes one immutable Delivery and no Decision revision", async () => {
    const dir = scratch();
    const payload = join(dir, "payload.json");
    writeFileSync(payload, JSON.stringify({ repo: "example/collie", id: 93, body: "LGTM" }));
    const external: string[][] = [];
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      delivery: { gitlab: async (args) => { external.push([...args]); return { external_id: "note-1" }; } },
      decide: () => ({
        decision: { why: "Comment after human approval", actions: [{ kind: "emit_command", risk_tags: ["outbound_message"], egress: {
          target: "gitlab", op: "comment", payload_ref: payload,
        } }], run: { kind: "review", task_ref: null } },
        request: null, message: null,
      }),
    });
    const [ready] = await service.process(event);
    const decision = ready.decision!;
    const approval = ready.request!;
    expect(askOf(approval)).toMatchObject({ kind: "approval", action_ref: `${decision.id}:0` });
    await expect(service.deliver(decision.id)).rejects.toThrow("current Approval");
    expect(external).toEqual([]);
    const answered = await service.reply({ request_id: approval.id, option: "accept", message: "", turn_id: "turn-approve" });
    expect(external).toHaveLength(1);
    expect(answered.delivery).toMatchObject({ decision_ref: decision.id, action_ref: `${decision.id}:0`, op: "comment", outcome: "commented" });
    expect(service.ledger.history("decision").filter((item) => !askOf(item))).toHaveLength(1);
    expect(service.ledger.decisions[0]).toEqual(decision);
    expect(await service.deliver(decision.id)).toEqual(answered.delivery);
    await service.reply({ request_id: approval.id, option: "accept", message: "", turn_id: "turn-approve" });
    expect(external).toHaveLength(1);
    const next = await service.process({
      ...event, id: "ev_deliverylane1", key: "mr!93@delivery-next",
      revision: { kind: "git", value: "delivery-next" },
    });
    expect(next).toHaveLength(1);
    expect(next[0].decision?.input_ref).toBe("ev_deliverylane1");
    expect(service.ledger.history("decision").filter((item) => !askOf(item))).toHaveLength(2);
    expect(external).toHaveLength(1);
    expectImmutableDecisions(service);
  });

  test("snoozed and superseded Approval Replies remain history and never execute", async () => {
    for (const mode of ["snoozed", "superseded"] as const) {
      const dir = scratch();
      const payload = join(dir, "payload.json");
      writeFileSync(payload, JSON.stringify({ repo: "example/collie", id: 93, body: "LGTM" }));
      let external = 0;
      const service = new CollieService({
        stateDir: dir, ruleset, agent: { run: async () => [] },
        delivery: { gitlab: async () => { external += 1; return {}; } },
        decide: (job: Json) => job.message.key?.startsWith("human:turn:")
          ? question("New instruction", { supersedes_ref: approval.id })
          : { decision: { why: "Needs approval", actions: [{ kind: "emit_command", risk_tags: ["outbound_message"], egress: {
            target: "gitlab", op: "comment", payload_ref: payload,
          } }], run: { kind: "review", task_ref: null } }, request: null, message: null },
      });
      const [result] = await service.process(event);
      const approval = result.request!;
      if (mode === "snoozed") {
        await service.reply({ request_id: approval.id, option: "later", message: "", turn_id: "turn-later", snooze_until: "2999-01-01T00:00:00Z" });
      } else {
        await service.chatTurn({ space: "collie", turn_id: "turn-supersede", message: "New instruction" });
      }
      await service.reply({ request_id: approval.id, option: "accept", message: "", turn_id: "turn-late-accept" });
      expect(external).toBe(0);
      expect(service.ledger.deliveries).toEqual([]);
      await expect(service.deliver(result.decision!.id)).rejects.toThrow("current Approval");
    }
  });

  test("drain retains filename ordering without turning noop Decisions into queue items", async () => {
    const dir = scratch();
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] }, decide: () => noop() });
    const incoming = join(dir, "incoming");
    mkdirSync(incoming, { recursive: true });
    const source = (n: number) => ({
      ...structuredClone(event), id: `ev_drain${String(n).padStart(4, "0")}`,
      key: `mr!${n}@drain-${n}`, revision: { kind: "git", value: `drain-${n}` },
      object: { ...event.object, id: `mr!${n}` },
      // A file dropped into the intake directory is an outside party: its body has to be a file
      // Collie itself wrote.
      data_ref: join(dir, `drain-${n}.json`),
      merge: { ...event.merge, lane_key: `mr-review:mr:mr!${n}`, object_key: `mr:mr!${n}` },
    });
    writeFileSync(join(incoming, "02-second.json"), JSON.stringify(source(2)));
    writeFileSync(join(incoming, "01-first.json"), JSON.stringify(source(1)));
    const drained = await service.drain(incoming);
    expect(drained.map((result) => result.decision?.input_ref)).toEqual(["ev_drain0001", "ev_drain0002"]);
    // Taken in: the Ledger holds the Event and `intake/` its body, so no marker file is left.
    expect(readdirSync(incoming)).toEqual([]);
    expect(await service.drain(incoming)).toEqual([]);
    expect(notifications(dir)).toEqual([]);
  });
});

describe("service review regressions", () => {
  test("an incomplete Accept resumes after restart without duplicating or mismanaging its Reply", async () => {
    const dir = scratch();
    let attempts = 0;
    let state = "ready";
    const run = async (args: string[]) => {
      if (args[0] === "list") return [];
      if (args[0] === "show") return { ref: "RETRY-1", folder: "/repo", state };
      if (args[0] === "accept") {
        attempts += 1;
        if (attempts === 1) throw new Error("accept temporarily failed");
        state = "done";
        return { ref: "RETRY-1", state };
      }
      return { ok: true };
    };
    const first = new CollieService({ stateDir: dir, ruleset, agent: { run } });
    const adopted = await first.inboxAdopt({ space: "collie", task_ref: "RETRY-1", title: "Retry acceptance" });
    const decision = first.ledger.decisions.find((item) => item.id === adopted.decision_id)!;
    const receipt = receiptFor(decision, "rc_retryaccept1");
    await first.acceptReceipt(decision.id, receipt, "/repo");
    const input = { task_ref: "RETRY-1", receipt_ref: receipt.id, option: "accept", message: "", turn_id: "turn-retry-accept" };
    await expect(first.reply(input)).rejects.toThrow("accept temporarily failed");
    expect(first.ledger.inputs.filter((message) => message.reply)).toHaveLength(1);

    const restarted = new CollieService({ stateDir: dir, ruleset, agent: { run } });
    const completed = await restarted.reply(input);
    expect(attempts).toBe(2);
    expect(completed.reply.reply.turn_id).toBe(input.turn_id);
    expect(restarted.ledger.inputs.filter((message) => message.reply)).toHaveLength(1);
    expect(await restarted.reply(input)).toEqual(completed);
    expect(attempts).toBe(2);
    await expect(restarted.reply({ ...input, message: "different" })).rejects.toThrow("different Reply");
    expect(attempts).toBe(2);
  });

  test("an incomplete committed spawn resumes from its binding and persists the completed outcome", async () => {
    const dir = scratch();
    let adds = 0;
    let starts = 0;
    let shows = 0;
    const run = async (args: string[]) => {
      if (args[0] === "list") return [];
      if (args[0] === "add") { adds += 1; return { ref: "RETRY-2" }; }
      if (args[0] === "start") {
        starts += 1;
        if (starts > 1) throw new Error("Task is already running");
        return { ref: "RETRY-2", state: "running" };
      }
      if (args[0] === "release") return { ok: true };
      if (args[0] === "show") {
        shows += 1;
        if (shows === 1) throw new Error("proof temporarily unavailable");
        return { ref: "RETRY-2", state: "ready", started_at: 1, ready_at: 2,
          evidence: { summary: "ready", details: "tested", commits: { list: [{ sha: "abc1234", subject: "work" }] }, proof: { id: "proof-retry", title: "proof" } } };
      }
      return { ok: true };
    };
    const input = { space: "collie", turn_id: "turn-retry-spawn", message: "Spawn once" };
    const turn = () => ({ decision: { why: "Spawn once", actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
      title: "Retry spawn", brief_ref: "/tmp/retry.md", base: "current", access: "edit",
      repodir: null, acceptance: ["改动已提交"], proof_required: ["commit:*"],
    } }], run: { kind: "build", task_ref: null } }, request: null, message: null });
    const first = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } }, decide: judge(turn) });
    await expect(first.chatTurn(input)).rejects.toThrow("proof temporarily unavailable");
    expect(adds).toBe(1);
    expect(starts).toBe(1);
    const original = first.ledger.decisions.find((decision) => decision.actions.some((action) => action.kind === "spawn_task"))!;
    expect(first.ledger.decisions.some((decision) => decision.supersedes_ref === original.id)).toBe(true);

    const restarted = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } }, decide: judge(turn) });
    const completed = await restarted.chatTurn(input);
    expect(adds).toBe(1);
    expect(completed.decision?.run.task_ref).toBe("RETRY-2");
    expect(starts).toBe(1);
    // One more show than before: a folder is confirmed against the store that owns the ref.
    expect(shows).toBe(4);
    expect(restarted.ledger.receipts).toHaveLength(1);
    const afterRestart = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } }, decide: judge(turn) });
    expect(await afterRestart.chatTurn(input)).toEqual(completed);
    expect(adds).toBe(1);
    expect(starts).toBe(1);
    expect(shows).toBe(4);
    await expect(afterRestart.chatTurn({ ...input, space: "other" })).rejects.toThrow("different space");
    await expect(afterRestart.chatTurn({ ...input, message: "Different words" })).rejects.toThrow("different words");
  });

  test("human.reply schema validation rejects malformed snooze and oversized input before persistence", async () => {
    const dir = scratch();
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] }, decide: () => question("Choose one") });
    const committed = await service.chatTurn({ space: "collie", turn_id: "turn-validation-request", message: "Choose one" });
    const requestId = committed.request!.id;
    const invalid = [
      { option: "later", message: "", turn_id: "turn-missing-snooze" },
      { request_id: requestId, option: "later", message: "", turn_id: "turn-invalid-date", snooze_until: "not-a-date" },
      { request_id: requestId, message: "x".repeat(20_001), turn_id: "turn-too-long" },
    ];
    for (const input of invalid) await expect(service.reply(input)).rejects.toThrow();
    expect(service.ledger.inputs.filter((message) => message.reply)).toEqual([]);
    const restarted = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] } });
    expect(restarted.ledger.pendingAsks("2026-12-03T00:00:00Z").map((request) => request.id)).toEqual([requestId]);
    await restarted.reply({ request_id: requestId, option: "drop", message: "Valid answer", turn_id: "turn-valid-answer" });
    expect(restarted.ledger.pendingAsks("2026-12-03T00:00:00Z")).toEqual([]);
  });

  test("a reply whose words break the title rule is still recorded", async () => {
    const dir = scratch();
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] }, decide: () => question("Choose one") });
    const committed = await service.chatTurn({ space: "collie", turn_id: "turn-title-rule-request", message: "Choose one" });
    const words = '{\n  "path": "olap/sol-datum",\n}';
    await service.reply({ request_id: committed.request!.id, message: words, turn_id: "turn-title-rule-answer" });
    const [recorded] = service.ledger.inputs.filter((message) => message.reply);
    expect(recorded.title).toBe("Reply");
    expect(recorded.reply.message).toBe(words);
  });

  test("a reply the Inbox recorded and nobody judged is judged by the service once it is old enough", async () => {
    const dir = scratch();
    let now = "2026-12-03T10:00:00Z";
    const service = new CollieService({
      stateDir: dir, ruleset, now: () => new Date(now), agent: { run: async () => [] },
      decide: () => ({
        decision: { why: "回复已收到，无需行动", actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } },
        request: null, message: null,
      }),
    });
    await service.reply({ space: "collie", turn_id: "turn-sweep", message: "仓库在 projects/miergo", record_only: true });
    const [saved] = service.ledger.withReply("input");
    // Still inside the grace: the pane's Assistant may be judging it right now.
    expect(await service.sweepUnansweredReplies()).toEqual([]);
    now = "2026-12-03T10:04:00Z";
    expect(await service.sweepUnansweredReplies()).toEqual([saved.id]);
    // The judgment runs in the background; it names the Reply once it lands.
    await Bun.sleep(50);
    expect(service.ledger.pointingAt("decision", saved.id)).toHaveLength(1);
    // Judged now: the next round leaves it alone.
    expect(await service.sweepUnansweredReplies()).toEqual([]);
  });

  test("a sweep judges a Reply once at a time, and backs off after a failure", async () => {
    const dir = scratch();
    let now = "2026-12-03T10:00:00Z";
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const service = new CollieService({
      stateDir: dir, ruleset, now: () => new Date(now), agent: { run: async () => [] },
      decide: async () => {
        calls += 1;
        if (calls === 1) { await gate.promise; throw new Error("judge said nothing"); }
        return {
          decision: { why: "回复已收到，无需行动", actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } },
          request: null, message: null,
        };
      },
    });
    await service.reply({ space: "collie", turn_id: "turn-backoff", message: "补充一句", record_only: true });
    const [saved] = service.ledger.withReply("input");
    now = "2026-12-03T10:04:00Z";
    expect(await service.sweepUnansweredReplies()).toEqual([saved.id]);
    // The first judge is still running: a second sweep must not start another one beside it.
    expect(await service.sweepUnansweredReplies()).toEqual([]);
    gate.resolve();
    await Bun.sleep(50);
    // It failed, so the next try waits a minute; after that it tries again and lands.
    expect(await service.sweepUnansweredReplies()).toEqual([]);
    now = "2026-12-03T10:05:30Z";
    expect(await service.sweepUnansweredReplies()).toEqual([saved.id]);
    await Bun.sleep(50);
    expect(service.ledger.pointingAt("decision", saved.id)).toHaveLength(1);
  });

  test("a late accept during snooze remains unauthorized after the snooze expires", async () => {
    const dir = scratch();
    const payload = join(dir, "payload.json");
    writeFileSync(payload, JSON.stringify({ repo: "example/collie", id: 93, body: "LGTM" }));
    let now = "2026-12-03T00:00:00Z";
    let external = 0;
    const service = new CollieService({
      stateDir: dir, ruleset, now: () => new Date(now), agent: { run: async () => [] },
      delivery: { gitlab: async () => { external += 1; return {}; } },
      decide: () => ({ decision: { why: "Needs approval", actions: [{ kind: "emit_command", risk_tags: ["outbound_message"], egress: {
        target: "gitlab", op: "comment", payload_ref: payload,
      } }], run: { kind: "review", task_ref: null } }, request: null, message: null }),
    });
    const [pending] = await service.process(event);
    const requestId = pending.request!.id;
    await service.reply({ request_id: requestId, option: "later", message: "", turn_id: "turn-expiry-later", snooze_until: "2026-12-03T01:00:00Z" });
    now = "2026-12-03T00:30:00Z";
    const late = { request_id: requestId, option: "accept", message: "", turn_id: "turn-expiry-accept" };
    await service.reply(late);
    now = "2026-12-03T02:00:00Z";
    await service.reply(late);
    await expect(service.deliver(pending.decision!.id)).rejects.toThrow("current Approval");
    expect(external).toBe(0);
    expect(service.ledger.deliveries).toEqual([]);
  });

  test("terminal Task Reply closes the originating lane so a subsequent Event dispatches", async () => {
    const dir = scratch();
    const agent = worker();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run }, workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.source === "collie" ? noop("HAT-42") : spawn(),
    });
    await service.process(event);
    const receipt = service.ledger.receipts[0];
    await service.reply({ task_ref: "HAT-42", receipt_ref: receipt.id, option: "accept", message: "", turn_id: "turn-close-task-lane" });
    const next = await service.process({
      ...event, id: "ev_nextlane00001", key: "mr!93@next-lane",
      revision: { kind: "git", value: "next-lane" },
    });
    expect(next).toHaveLength(1);
    expect(service.ledger.decisions.some((decision) => decision.input_ref === "ev_nextlane00001"
      && decision.actions.some((action) => action.kind === "spawn_task"))).toBe(true);
    expect(agent.calls.filter((call) => call[0] === "add")).toHaveLength(2);
  });

  test("actions-empty continuation starts an existing Task without supersedes_ref; adopt stays inert", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    let state = "todo";
    const run = async (args: string[]) => {
      if (args[0] !== "list") calls.push([...args]);
      if (args[0] === "list") return [];
      if (args[0] === "show" && !args.includes("--evidence")) return { ref: "EXISTING-1", title: "Existing", folder: "/repo", state };
      if (args[0] === "start") { state = "running"; return { ref: "EXISTING-1", state }; }
      if (args[0] === "release") return { ok: true };
      return { ref: "EXISTING-1", state: "ready", started_at: 1, ready_at: 2,
        evidence: { summary: "continued", details: "tested", commits: { list: [{ sha: "abc1234", subject: "work" }] }, proof: { id: "proof-existing", title: "proof" } } };
    };
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } },
      decide: judge(() => ({ decision: { why: "Resume existing work", actions: [], run: { kind: "build", task_ref: "EXISTING-1" } }, request: null, message: null })),
    });
    const adopted = await service.inboxAdopt({ space: "collie", task_ref: "EXISTING-1", title: "Existing", kind: "build" });
    // The judge links the Task it was given; an adoption starts nothing.
    expect(service.ledger.decisions[0].decided_by).toBe("assistant");
    expect(calls.some((call) => call[0] === "start")).toBe(false);
    const continued = await service.chatTurn({ space: "collie", turn_id: "turn-plain-continuation", message: "继续" });
    expect(continued.decision?.run.task_ref).toBe("EXISTING-1");
    expect(calls.filter((call) => call[0] === "add")).toEqual([]);
    expect(calls.filter((call) => call[0] === "start")).toHaveLength(1);
    expect(service.ledger.receipts).toHaveLength(1);
  });

  test("successful add with failed start persists binding and retries start without another add", async () => {
    const dir = scratch();
    let adds = 0;
    let starts = 0;
    let state = "todo";
    const run = async (args: string[]) => {
      if (args[0] === "list") return [];
      if (args[0] === "add") { adds += 1; return { ref: "START-RETRY-1" }; }
      if (args[0] === "start") {
        starts += 1;
        if (starts === 1) throw new Error("start failed after add");
        state = "running";
        return { ref: "START-RETRY-1", state };
      }
      if (args[0] === "release") return { ok: true };
      if (args[0] === "show" && !args.includes("--evidence")) return { ref: "START-RETRY-1", folder: "/repo", state };
      return { ref: "START-RETRY-1", state: "ready", started_at: 1, ready_at: 2,
        evidence: { summary: "ready", details: "tested", commits: { list: [{ sha: "abc1234", subject: "work" }] }, proof: { id: "proof-start-retry", title: "proof" } } };
    };
    const input = { space: "collie", turn_id: "turn-start-retry", message: "Bind before start" };
    const turn = () => ({ decision: { why: "Bind before start", actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
      title: "Start retry", brief_ref: "/tmp/start-retry.md", base: "current", access: "edit",
      repodir: null, acceptance: ["改动已提交"], proof_required: ["commit:*"],
    } }], run: { kind: "build", task_ref: null } }, request: null, message: null });
    const first = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } }, decide: judge(turn) });
    await expect(first.chatTurn(input)).rejects.toThrow("start failed after add");
    const original = first.ledger.decisions.find((decision) => decision.actions.some((action) => action.kind === "spawn_task"))!;
    expect(first.ledger.decisions.find((decision) => decision.supersedes_ref === original.id)?.run.task_ref).toBe("START-RETRY-1");
    expect([adds, starts]).toEqual([1, 1]);

    const restarted = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } }, decide: judge(turn) });
    const completed = await restarted.chatTurn(input);
    expect(completed.decision?.run.task_ref).toBe("START-RETRY-1");
    expect([adds, starts]).toEqual([1, 2]);
    expect(restarted.ledger.receipts).toHaveLength(1);
  });

  test("continuation recovery resumes a persisted Receipt before any second start", async () => {
    const dir = scratch();
    let starts = 0;
    let failReady = true;
    const run = async (args: string[]) => {
      if (args[0] === "list") return [];
      if (args[0] === "start") { starts += 1; return { ref: "RECEIPT-RETRY-1", state: "running" }; }
      if (args[0] === "release") return { ok: true };
      return { ref: "RECEIPT-RETRY-1", state: "ready", started_at: 1, ready_at: 2,
        evidence: { summary: "ready", details: "tested", commits: { list: [{ sha: "abc1234", subject: "work" }] }, proof: { id: "proof-receipt-retry", title: "proof" } } };
    };
    const options = {
      stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } },
      decide: (job: Json) => {
        if (job.message.source === "collie" && failReady) throw new Error("Assistant failed after Receipt");
        if (job.message.key?.startsWith("human:turn:")) {
          return { decision: { why: "Continue existing", actions: [], run: { kind: "build", task_ref: "RECEIPT-RETRY-1" } }, request: null, message: null };
        }
        return noop("RECEIPT-RETRY-1");
      },
    };
    const first = new CollieService(options);
    await first.inboxAdopt({ space: "collie", task_ref: "RECEIPT-RETRY-1", title: "Existing" });
    const input = { space: "collie", turn_id: "turn-receipt-retry", message: "继续" };
    await expect(first.chatTurn(input)).rejects.toThrow("Assistant failed after Receipt");
    expect(starts).toBe(1);
    expect(first.ledger.receipts).toHaveLength(1);
    expect(first.ledger.receipts[0].task.state_changed_at).toBe(new Date(2).toISOString());
    failReady = false;

    const restarted = new CollieService(options);
    const completed = await restarted.chatTurn(input);
    expect(completed.decision?.run.task_ref).toBe("RECEIPT-RETRY-1");
    expect(starts).toBe(1);
    expect(restarted.ledger.receipts).toHaveLength(1);
    expect(restarted.ledger.decisions.filter((decision) => decision.run?.task_ref === "RECEIPT-RETRY-1" && decision.actions.some((action) => action.kind === "spawn_task"))).toEqual([]);
  });

  test("a duplicate receipt still resumes coordination when the first attempt failed", async () => {
    const dir = scratch();
    let attempts = 0;
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => args[0] === "list" ? [] : { ok: true } },
      decide: () => {
        attempts += 1;
        // The adopt is judged first; the first Receipt's judgment is the one that fails.
        if (attempts === 2) throw new Error("Assistant failed after Receipt");
        return noop("RECEIPT-RETRY-1");
      },
    });
    const adopted = await service.inboxAdopt({ space: "collie", task_ref: "RECEIPT-RETRY-1", title: "Recover" });
    const linked = service.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
    const receipt = receiptFor(linked);
    await expect(service.acceptReceipt(linked.id, receipt, "/repo/collie")).rejects.toThrow("Assistant failed after Receipt");
    const decisions = service.ledger.decisions.length;
    const recovered = await service.acceptReceipt(linked.id, { ...receipt, id: "rc_ready0000002" }, "/repo/collie");
    expect(recovered.decision.actions[0].kind).toBe("noop");
    expect(service.ledger.receipts).toHaveLength(1);
    expect(service.ledger.decisions.length).toBe(decisions + 1);
  });

  test("a structured Question answer settles without judging and closes the source lane", async () => {
    const dir = scratch();
    let judgedReplies = 0;
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      decide: (job) => {
        if (job.message.reply) judgedReplies += 1;
        return question("Resolve this Event");
      },
    });
    const [pending] = await service.process(event);
    const replied = await service.reply({ request_id: pending.request!.id, option: "drop", message: "", turn_id: "turn-drop-lane" });
    expect(replied.result).toBeNull();
    expect(judgedReplies).toBe(0);
    expect(service.ledger.pendingAsks("2026-12-03T00:00:00Z")).toEqual([]);
    const source = service.ledger.factOf("input", pending.request!.input_ref);
    const sourceLane = `assistant:${source.object.kind}:${source.object.id}`;
    const lane = service.ingress.snapshot().lanes.find(([key]: [string, Json]) => key === sourceLane);
    expect(lane[1].open).toBe(false);
    const next = await service.process({
      ...event, id: "ev_droplane0001", key: "mr!93@drop-next",
      revision: { kind: "git", value: "drop-next" },
    });
    expect(next).toHaveLength(1);
    expect(askOf(next[0].request)?.prompt).toBe("Resolve this Event");
  });

  test("a spawn runs its task in the folder and Space the Decision named", async () => {
    const dir = scratch();
    const web = join(dir, "web");
    mkdirSync(web, { recursive: true });
    // Collie checks the directory it is told to spawn in: a Task runs in a git repository.
    mkdirSync(join(web, ".git"), { recursive: true });
    const agent = worker();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run },
      workspaces: { collie: { folder: dir } },
      decide: (job) => job.message.source === "collie" ? noop("HAT-42") : {
        decision: {
          why: "Build the web project",
          actions: [{ kind: "spawn_task", risk_tags: [], spawn: { title: "Web work", brief_ref: "/tmp/brief.md", base: "current", access: "edit", repodir: null, acceptance: ["改动已提交"], proof_required: ["commit:*"] } }],
          run: { kind: "build", task_ref: null },
        },
        request: null, message: null,
      },
    });
    await service.chatTurn({ space: "collie", repodir: web, turn_id: "turn-task-store", message: "Build the web project" });
    const add = agent.calls.find((call) => call[0] === "add")!;
    // The folder the Decision named is where the Task runs; it is not a settings layer.
    expect(add[add.indexOf("--folder") + 1]).toBe(web);
    expect(add[add.indexOf("--space") + 1]).toBe("collie");
    expect(add[1]).toBe("Web work");
    // What the person's settings say is resolved by the task layer itself, from the folder and the
    // Space: a spawn carries neither.
    expect(add).not.toContain("--task-store");
  });

  test("one Space's max_running never reaches another Space's store", () => {
    // The rule the task layer applies: a Space's layer is the one that names the task's folder.
    const settings = {
      everywhere: { tasks: { max_running: 1 } },
      spaces: {
        collie: { folder: "/repo/collie", tasks: { max_running: 5 } },
        philip: { folder: "/repo/philip", tasks: { max_running: 3 } },
      },
    };
    const of = (folder: string, space: string) => Number(settingsFor(settingsLayers({ settings, folder, space })).tasks?.max_running);
    expect(of("/repo/collie", "collie")).toBe(5);
    expect(of("/repo/philip", "philip")).toBe(3);
    // A Space's values never reach another Space's folder: the folder's own Space is the one that applies.
    expect(of("/repo/philip", "collie")).toBe(3);
    expect(of("/repo/collie", "philip")).toBe(5);
    // A folder no Space names gets Everywhere's.
    expect(of("/repo/other", "collie")).toBe(1);
  });

  test("a per-Space driver and Role runner override reach the adapter, not a root profile", async () => {
    const dir = scratch();
    const agent = worker();
    const settingsPath = join(dir, "settings.json");
    // A stale root-level profile: it must no longer be read at all.
    writeFileSync(settingsPath, JSON.stringify({
      driver: { agent: "claude", model: "root-model", effort: "low" },
      reviewer: { agent: "claude" },
      spaces: {
        collie: {
          roles: {
            driver: { agent: "codex", model: "space-model", effort: "xhigh", fast: true, perm: "full" },
            reviewer: { agent: "codex", model: "review-model" },
          },
        },
      },
    }));
    const briefs: string[] = [];
    const run = async (args: string[]) => {
      if (args[0] === "add") briefs.push(args[args.indexOf("--prompt") + 1] ?? "");
      return agent.run(args);
    };
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run }, settingsPath,
      workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.source === "collie" ? noop("HAT-42") : spawn(),
    });
    await service.process(event);
    const add = agent.calls.find((call) => call[0] === "add")!;
    // The Space's driver layer is what starts the Task: the root profile no longer overrides it.
    expect(add.slice(add.indexOf("--agent"), add.indexOf("--agent") + 2)).toEqual(["--agent", "codex"]);
    expect(add).toContain("--model");
    expect(add[add.indexOf("--model") + 1]).toBe("space-model");
    expect(add[add.indexOf("--effort") + 1]).toBe("xhigh");
    expect(add[add.indexOf("--perm") + 1]).toBe("full");
    expect(add).not.toContain("root-model");
    // The reviewer runner goes into the brief's Role catalog, from the Space layer.
    expect(briefs[0]).toContain("review-model");
    expect(briefs[0]).toContain("review-model");
    expect(briefs[0]).not.toContain("root-model");
  });

  test("an inherited effort the role's agent cannot run is dropped from the brief", async () => {
    const dir = scratch();
    const agent = worker();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({
      everywhere: { roles: { reviewer: { agent: "omp", effort: "persistent" } } },
      spaces: { collie: { roles: { reviewer: { agent: "pi" } } } },
    }));
    const briefs: string[] = [];
    const run = async (args: string[]) => {
      if (args[0] === "add") briefs.push(args[args.indexOf("--prompt") + 1] ?? "");
      return agent.run(args);
    };
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run }, settingsPath,
      workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.source === "collie" ? noop("HAT-42") : spawn(),
    });
    await service.process(event);
    expect(briefs[0]).toContain('"agent":"pi"');
    expect(briefs[0]).not.toContain('"effort":"persistent"');
  });
});

describe("Workspace settings surface", () => {
  test("the page gets every task key with its source, and whether the picked scope sets it", () => {
    const dir = scratch();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({
      everywhere: { tasks: { max_running: 1 } },
      spaces: { collie: { tasks: { base: "release" } } },
    }));
    const service = new CollieService({
      stateDir: dir, ruleset, settingsPath,
      workspaces: { collie: { folder: dir }, philip: { folder: join(dir, "philip") } },
    });
    const space = service.workspaceSettings({ space: "collie" });
    expect(space.scope).toBe("space");
    expect(space.tasks.max_running).toEqual({ value: 1, source: "everywhere", own: false });
    expect(space.tasks.base).toEqual({ value: "release", source: "space", own: true });
    expect(space.tasks.start_notes).toEqual({ value: "", source: "default", own: false });
    // The page picks Spaces from Herdr's live list, so the view carries none of its own.
    expect(space.spaces).toBeUndefined();

    const everywhere = service.workspaceSettings();
    expect(everywhere.scope).toBe("everywhere");
    expect(everywhere.space).toBeNull();
    expect(everywhere.tasks.max_running).toEqual({ value: 1, source: "everywhere", own: true });
    // A Space's own key is not in force at Everywhere: there it is the default, unset here.
    expect(everywhere.tasks.base).toEqual({ value: "", source: "default", own: false });
  });

  test("writing refuses an empty assistant key and an unknown layer, and clears a text override on an empty value", () => {
    const dir = scratch();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ spaces: { collie: { tasks: { base: "release" } } } }));
    const assistantPath = join(dir, "assistant.json");
    const service = new CollieService({
      stateDir: dir, ruleset, settingsPath, assistant: { settingsPath: assistantPath },
    });
    expect(() => service.writeWorkspaceSetting({
      file: "assistant", layer: "space", space: "collie", kind: "assistant", value: "x",
    })).toThrow("a assistant setting needs a key");
    expect(() => service.writeWorkspaceSetting({
      layer: "project", space: "collie", kind: "task", key: "base", value: "x",
    })).toThrow("unknown layer: project");
    expect(() => service.writeWorkspaceSetting({
      layer: "space", space: "collie", kind: "task", key: "worktrees", value: false,
    })).toThrow("unknown task setting: worktrees");
    service.writeWorkspaceSetting({ layer: "space", space: "collie", kind: "task", key: "base", value: "" });
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).spaces?.collie?.tasks).toBeUndefined();
  });


  test("a connection and a repository are checked against the provider, without ever returning a token", async () => {
    const { checkConnection, checkRepo } = await import("../service/verify.ts");
    const now = new Date("2026-01-01T00:00:00Z");
    const seen: string[] = [];
    const ok = (body: unknown) => async (url: string, init: { headers: Record<string, string> }) => {
      seen.push(`${url} ${JSON.stringify(init.headers)}`);
      return { ok: true, status: 200, statusText: "OK", json: async () => body };
    };
    const missing = async () => ({ ok: false, status: 404, statusText: "Not Found", json: async () => ({}) });
    const gitlab = { provider: "gitlab", api_base_url: "https://git.example/api/v4", token_ref: "gl" };
    const github = { provider: "github", api_base_url: "https://api.github.com", token_ref: "gh" };

    process.env.COLLIE_SECRETS_HOME = scratch();
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(`${process.env.COLLIE_SECRETS_HOME}/`, { recursive: true });
    writeFileSync(`${process.env.COLLIE_SECRETS_HOME}/vault.json`, JSON.stringify({ secrets: { gl: "glpat-x", gh: "ghp-y" } }));

    // The token travels in the provider's own header and never comes back in the answer.
    const who = await checkConnection(gitlab, now, ok({ username: "zhang" }) as never);
    expect(who).toEqual({ vault: true, api: { ok: true, who: "zhang", at: now.toISOString() }, at: now.toISOString() });
    expect(JSON.stringify(who)).not.toContain("glpat-x");
    expect(seen.at(-1)).toContain("private-token");
    expect(await checkConnection(github, now, ok({ login: "mi" }) as never)).toMatchObject({ api: { who: "mi" } });
    expect(seen.at(-1)).toContain("Bearer");

    // A repository is one call: GitLab by encoded path, GitHub by owner/name.
    expect(await checkRepo(gitlab, "olap/miergo", now, ok({}) as never)).toEqual({ ok: true, at: now.toISOString() });
    expect(seen.at(-1)).toContain("/projects/olap%2Fmiergo");
    expect(await checkRepo(github, "olap/miergo", now, ok({}) as never)).toEqual({ ok: true, at: now.toISOString() });
    expect(seen.at(-1)).toContain("/repos/olap/miergo");
    expect(await checkRepo(gitlab, "nope/nope", now, missing as never)).toEqual({ ok: false, error: "404 not found", at: now.toISOString() });

    // No token in the vault: nothing is called.
    const before = seen.length;
    expect(await checkConnection({ provider: "gitlab", api_base_url: "https://x/api/v4", token_ref: "absent" }, now, ok({}) as never))
      .toEqual({ vault: false, at: now.toISOString() });
    expect(seen.length).toBe(before);
  });

  test("how often sources are read is one interval, written at the root of sources.json", () => {
    const dir = scratch();
    const configDir = join(dir, "config");
    const service = new CollieService({ stateDir: dir, ruleset, configDir });
    service.writeWorkspaceSetting({ kind: "ingress", every: "2m" });
    expect(JSON.parse(readFileSync(join(configDir, "sources.json"), "utf8")).poll).toEqual({ every: "2m" });
    expect(service.ingressView().poll).toEqual({ every: "2m" });
    // A source's own interval no longer counts: the pace belongs to the machine.
    service.writeWorkspaceSetting({ kind: "ingress", source: "s", value: { connection: "c", repos: ["g/p"], every: "5s" } });
    expect(service.ingressView().poll).toEqual({ every: "2m" });
    expect(service.ingressView().sources.s.every).toBe("5s");
  });


  test("a write naming another machine's Space is refused, and this machine's passes", () => {
    const dir = scratch();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ here: "local", spaces: { collie: {} } }));
    const service = new CollieService({ stateDir: dir, ruleset, settingsPath });
    expect(() => service.writeWorkspaceSetting({
      layer: "space", space: "collie", machine: "vm-b", kind: "task", key: "max_running", value: 3,
    })).toThrow("another machine");
    service.writeWorkspaceSetting({
      layer: "space", space: "collie", machine: "local", kind: "task", key: "max_running", value: 3,
    });
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).spaces.collie.tasks.max_running).toBe(3);
  });
});

describe("Notify and Machines settings", () => {
  test("a Task always alerts, a Request follows the Space's Notify level, and alerts off silences both", async () => {
    const off = scratch();
    const offPath = join(off, "settings.json");
    writeFileSync(offPath, JSON.stringify({ spaces: { collie: { notify: { level: "off" } } } }));
    let turn = question("Which one?");
    const quiet = new CollieService({
      stateDir: off, ruleset, agent: { run: worker().run }, settingsPath: offPath,
      workspaces: { collie: { folder: "/repo/collie" } },
      decide: judge(() => turn),
    });
    await quiet.chatTurn({ space: "collie", turn_id: "turn-notify-off", message: "Which one?" });
    expect(notifications(off)).toEqual([]);
    // A new Task still alerts: tasks always do, whatever the Space's level.
    turn = spawn();
    await quiet.chatTurn({ space: "collie", turn_id: "turn-notify-task", message: "Spawn it" });
    expect(notifications(off)).toHaveLength(1);

    const silent = scratch();
    const silentPath = join(silent, "settings.json");
    writeFileSync(silentPath, JSON.stringify({ everywhere: { notify: { alerts: false } } }));
    let deviceTurn: Json = question("Which one?");
    const device = new CollieService({
      stateDir: silent, ruleset, agent: { run: worker().run }, settingsPath: silentPath,
      workspaces: { collie: { folder: "/repo/collie" } },
      decide: judge(() => deviceTurn),
    });
    await device.chatTurn({ space: "collie", turn_id: "turn-notify-silent", message: "Which one?" });
    deviceTurn = spawn();
    await device.chatTurn({ space: "collie", turn_id: "turn-notify-silent-task", message: "Spawn it" });
    expect(notifications(silent)).toEqual([]);
  });

  test("the Machines page gets one machine's rows and its health, and a write lands in that layer", async () => {
    const dir = scratch();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ everywhere: { machine: { start_memory: 70 } } }));
    const service = new CollieService({
      stateDir: dir, ruleset, settingsPath,
      // The health is read in this process, not by a probe: a test hands the reading in.
      machine: { health: () => ({ at: 1, cores: 8, load: 3.4, cpu: 43, mem_total: 100, mem_used: 60, memory: 60, disk: 80, disks: [] }) },
    });
    const view = await service.machineSettings();
    expect(view.scope).toBe("everywhere");
    expect(view.limits.start_memory).toEqual({ value: 70, source: "everywhere", own: true });
    expect(view.limits.start_load).toEqual({ value: 1, source: "default", own: false });
    expect(view.health).toMatchObject({ cpu: 43, cores: 8 });

    await service.writeWorkspaceSetting({ layer: "machine", machine: "local", kind: "machine", key: "start_memory", value: 50 });
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).machines.local.machine).toEqual({ start_memory: 50 });
    const own = await service.machineSettings({ machine: "local" });
    expect(own.limits.start_memory).toEqual({ value: 50, source: "machine", own: true });
    expect(() => service.writeWorkspaceSetting({
      layer: "space", space: "collie", kind: "machine", key: "start_memory", value: 50,
    })).toThrow("a machine setting is set Everywhere or per machine");
  });
});

describe("every configuration write goes through the service", () => {
  test("a Assistant runner field is validated there, and clearing one deletes it", () => {
    const dir = scratch();
    const assistantPath = join(dir, "assistant.json");
    writeFileSync(assistantPath, JSON.stringify({ everywhere: { assistant: { cli: "claude", model: "sonnet" } } }));
    const service = new CollieService({
      stateDir: dir, ruleset, configDir: dir, assistant: { settingsPath: assistantPath },
      runtime: { run: async () => "{}" },
    });
    expect(() => service.writeWorkspaceSetting({
      file: "assistant", layer: "everywhere", kind: "assistant", key: "cli", value: "other",
    })).toThrow("CLI must be claude, codex, omp or pi");
    service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "cli", value: "omp" });
    expect(JSON.parse(readFileSync(assistantPath, "utf8")).everywhere.assistant.cli).toBe("omp");
    service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "cli", value: "pi" });
    expect(JSON.parse(readFileSync(assistantPath, "utf8")).everywhere.assistant.cli).toBe("pi");
    service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "effort", value: "xhigh" });
    expect(JSON.parse(readFileSync(assistantPath, "utf8")).everywhere.assistant)
      .toEqual({ cli: "pi", model: "sonnet", effort: "xhigh" });
    service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "model", value: "" });
    expect(JSON.parse(readFileSync(assistantPath, "utf8")).everywhere.assistant)
      .toEqual({ cli: "pi", effort: "xhigh" });
  });

});


describe("the snapshot carries what the Collaboration and Ingress tabs show", () => {
  test("roles, Assistant and ingress, each with the layer it came from", async () => {
    const dir = scratch();
    const configDir = join(dir, "config");
    mkdirSync(configDir, { recursive: true });
    const settingsPath = join(configDir, "settings.json");
    const assistantPath = join(configDir, "assistant.json");
    writeFileSync(settingsPath, JSON.stringify({ everywhere: { roles: { reviewer: { model: "sonnet" } } } }));
    writeFileSync(assistantPath, JSON.stringify({ everywhere: { assistant: { cli: "codex" } } }));
    writeFileSync(join(configDir, "sources.json"), JSON.stringify({
      sources: { gitlab: { adapter: "gitlab", enabled: true } },
      clients: { native: { token_env: "COLLIE_TOKEN" } },
    }));
    const service = new CollieService({
      stateDir: dir, configDir, ruleset, settingsPath, assistant: { settingsPath: assistantPath },
      agent: { run: async () => ({}) }, runtime: { run: async () => "{}" }, workspaces: {},
    });
    await service.refreshSettingsSnapshot();

    const snapshot = JSON.parse(readFileSync(join(dir, "settings-snapshot.json"), "utf8"));
    const reviewer = snapshot.collaboration.roles.reviewer;
    expect(reviewer.value).toEqual({ model: "sonnet" });
    expect(reviewer.source).toBe("everywhere");
    expect(reviewer.own).toBe(true);
    // A role nobody set is still listed, so the tab can show the adapter's default.
    expect(snapshot.collaboration.roles.driver).toEqual({ value: {}, source: "default", own: false });
    expect(snapshot.collaboration.assistant).toEqual({ value: { cli: "codex" }, source: "everywhere", own: true });
    expect(snapshot.collaboration.pushed_from).toBeNull();
    expect(snapshot.ingress).toEqual({
      poll: {}, checks: { connections: {}, repos: {} }, secrets_error: null,
      connections: {},
      sources: { gitlab: { adapter: "gitlab", enabled: true } },
      apps: {},
      activity: { sources: {}, clients: {} },
      listener: null,
    });
  });
});
