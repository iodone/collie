import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";

const event = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();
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

function notifications(dir: string): string[] {
  const path = join(dir, "notifications");
  return existsSync(path) ? readdirSync(path).sort() : [];
}

function expectImmutableDecisions(service: CollieService): void {
  for (const decision of service.ledger.history("decision")) {
    for (const field of ["state", "settled", "card", "human_boundary", "decision_ref", "receipt_ref", "coordinator_ref"]) {
      expect(decision).not.toHaveProperty(field);
    }
  }
}

describe("CoordinatorResult service cutover", () => {
  test("an independent Question persists without a Decision and is the only active queue item", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      decide: () => question("Which branch should receive this change?"),
    });
    const [result] = await service.process(event);
    expect(result.decision).toBeNull();
    expect(result.request).toMatchObject({ kind: "question", prompt: "Which branch should receive this change?" });
    expect(service.ledger.decisions).toEqual([]);
    expect(service.ledger.requests).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "queue.json"), "utf8"))).toMatchObject({
      tasks: [], decisions: [], requests: [{ request_id: result.request!.request_id }],
    });
    expect(notifications(dir)).toEqual([`${result.request!.request_id}.json`]);
  });

  test("Chat-only CoordinatorResult stays Chat-only and commit is idempotent by turn_id", async () => {
    const dir = scratch();
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] } });
    const input = {
      space: "collie", turn_id: "turn-chat-only",
      result: { decision: null, request: null, message: "Explanation only" },
    };
    const first = await service.commitCoordinatorResult(input);
    const second = await service.commitCoordinatorResult(input);
    const restarted = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] } });
    const third = await restarted.commitCoordinatorResult(input);
    expect(first).toEqual(input.result);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(service.ledger.decisions).toEqual([]);
    expect(service.ledger.requests).toEqual([]);
    expect(service.ledger.messages).toHaveLength(1);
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
    expect(JSON.parse(readFileSync(join(dir, "queue.json"), "utf8"))).toEqual({ tasks: [], decisions: [], requests: [] });
    expect(notifications(dir)).toEqual([]);
    gate.resolve(noop());
    const [result] = await processing;
    expect(result.decision?.actions[0].kind).toBe("noop");
    expect(service.ledger.decisions).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "queue.json"), "utf8"))).toEqual({ tasks: [], decisions: [], requests: [] });
    expect(notifications(dir)).toEqual([]);
    expectImmutableDecisions(service);
  });

  test("invocation failure writes no waiting Decision or notification and retries the source Event", async () => {
    const dir = scratch();
    let fail = true;
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      decide: () => { if (fail) throw new Error("coordinator unavailable"); return noop(); },
    });
    await expect(service.process(event)).rejects.toThrow("coordinator unavailable");
    expect(service.ledger.decisions).toEqual([]);
    expect(service.ledger.requests).toEqual([]);
    expect(service.ledger.cases).toHaveLength(1);
    expect(notifications(dir)).toEqual([]);
    fail = false;
    const retried = await service.retryMessage(event.id);
    expect(retried.decision?.actions[0].kind).toBe("noop");
    expect(service.ledger.cases).toHaveLength(2);
    expect(service.ledger.decisions).toHaveLength(1);
    expect(notifications(dir)).toEqual([]);
  });

  test("spawn persists an immutable original plus a new atomic Task-binding continuation", async () => {
    const dir = scratch();
    const agent = worker();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run },
      workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.type === "task.ready" ? noop("HAT-42") : spawn(),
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
    expect(agent.calls.map((call) => call[0])).toEqual(["add", "start", "show", "release"]);
    expect(notifications(dir)).toEqual([`${binding.id}.json`]);
    expectImmutableDecisions(service);
  });

  test("headless runner unwraps its CoordinatorResult envelope", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: async () => [] },
      coordinator: {
        settings: { everywhere: { coordinator: { cli: "codex" } } },
        run: async () => JSON.stringify(question("Runner question")),
      },
    });
    const [result] = await service.process(event);
    expect(result.decision).toBeNull();
    expect(result.request?.prompt).toBe("Runner question");
    expect(service.ledger.requests).toHaveLength(1);
  });

  test("an event with no Space is refused, and the person is told which event it was", () => {
    const dir = scratch();
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] } });

    expect(() => service.intake({
      native_id: "evt-77", event: "note.created", source: "gitlab", subject: "olap/materialize!113", payload: {},
    })).toThrow("generic intake requires space or space_candidates");

    const files = notifications(dir);
    expect(files).toHaveLength(1);
    const note = JSON.parse(readFileSync(join(dir, "notifications", files[0]), "utf8"));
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
      if (args[0] === "add") briefs.push(readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"));
      return agent.run(args);
    };
    const guardedSpawn = () => {
      const result = spawn();
      result.decision.actions[0].spawn.access = "full";
      return result;
    };
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.type === "task.ready" ? noop("HAT-42") : guardedSpawn(),
    });
    const [pending] = await service.process(event);
    expect(pending.request?.kind).toBe("approval");
    expect(pending.decision?.risk.requires_approval).toBe(true);
    expect(agent.calls).toEqual([]);
    expect(service.ledger.decisions).toHaveLength(1);
    expect(notifications(dir)).toEqual([`${pending.request!.request_id}.json`]);

    const approved = await service.reply({
      request_id: pending.request!.request_id, option: "accept", message: "", turn_id: "turn-spawn-approval",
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

  test("a Coordinator start runs a Task in the repository directory the Decision names, not the Space root", async () => {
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
      if (["show", "start", "release"].includes(args[0])) {
        if (folder !== project) throw new Error(`${args[1]} isn't a task in ${folder} (its tasks are SW-n).`);
        if (args[0] === "show") {
          return { ...task, state: "ready", ready_at: 2, evidence: {
            summary: "ready", details: "tested", commits: { list: [["abc1234", "work"]] }, proof: { id: "proof-1", title: "tests passed" },
          } };
        }
        if (args[0] === "start") return { ...task, state: "running" };
        return { ref: task.ref, released: ["t1"] };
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

    await service.process(event);

    const start = calls.find((call) => call[0] === "start")!;
    expect(start[start.indexOf("--folder") + 1]).toBe(project);
    // The ready Receipt that follows releases the Task's agents in the same store.
    const release = calls.find((call) => call[0] === "release")!;
    expect(release[release.indexOf("--folder") + 1]).toBe(project);
  });

  test("noop supersession remains history and never restarts its Task", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => { if (args[0] !== "list") calls.push([...args]); return args[0] === "list" ? [] : { ref: "TASK-7" }; } },
    });
    const adopted = await service.adoptTicket({ space: "collie", task_ref: "TASK-7", title: "Existing task" });
    const result = await service.commitCoordinatorResult({
      space: "collie", turn_id: "turn-noop-continuation",
      result: { decision: { why: "No further execution", actions: [{ kind: "noop", risk_tags: [] }],
        run: { kind: "build", task_ref: "TASK-7" }, supersedes_ref: adopted.decision_id }, request: null, message: null },
    });
    expect(result.decision?.supersedes_ref).toBe(adopted.decision_id);
    expect(calls).toEqual([]);
  });

  test("approved priority remains metadata and does not restart or duplicate a Task", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => { if (args[0] !== "list") calls.push([...args]); return args[0] === "list" ? [] : { ref: "TASK-7" }; } },
    });
    const adopted = await service.adoptTicket({ space: "collie", task_ref: "TASK-7", title: "Existing task" });
    const pending = await service.commitCoordinatorResult({
      space: "collie", turn_id: "turn-priority",
      result: { decision: { why: "Prioritize after approval", actions: [{ kind: "priority", risk_tags: ["product_direction"],
        priority: { target_task: "TASK-7", value: 1 } }], run: { kind: "build", task_ref: "TASK-7" },
        supersedes_ref: adopted.decision_id }, request: null, message: null },
    });
    expect(pending.request?.kind).toBe("approval");
    expect(calls).toEqual([]);
    const approved = await service.reply({ request_id: pending.request!.request_id, option: "accept", message: "", turn_id: "turn-priority-accept" });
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
    const adopted = await service.adoptTicket({ space: "collie", task_ref: "ADOPT-1", title: "Ready delivery" });
    const linked = service.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
    const receipt = receiptFor(linked);
    const ready = await service.acceptReceipt(linked.id, receipt, "/repo/collie");
    expect(ready.request).toBeNull();
    expect(service.ledger.requests).toEqual([]);
    const before = service.ledger.history("decision").length;
    const accepted = await service.reply({
      task_ref: "ADOPT-1", receipt_ref: receipt.id, option: "accept", message: "", turn_id: "turn-accept-ready",
    });
    expect(accepted.reply).toMatchObject({ type: "human.reply", reply: { option: "accept", task_ref: "ADOPT-1", receipt_ref: receipt.id } });
    expect(calls).toContainEqual(["release", "ADOPT-1", "--folder", "/repo/collie", "--json"]);
    expect(calls.at(-1)).toEqual(["accept", "ADOPT-1", "--folder", "/repo/collie", "--json", "--done-by", "human"]);
    expect(service.ledger.history("decision")).toHaveLength(before);
    expect(service.ledger.requests).toEqual([]);
    expect(service.ticketShow({ ticket: "ADOPT-1" })).toMatchObject({ task_ref: "ADOPT-1", task_state: "done" });
    expectImmutableDecisions(service);
  });

  test("duplicate and non-advancing ready Receipts do not close acceptance or rerun Coordinator", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    let coordinated = 0;
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => { if (args[0] !== "list") calls.push([...args]); return args[0] === "list" ? [] : { ok: true }; } },
      decide: () => { coordinated += 1; return noop("ADOPT-1"); },
    });
    const adopted = await service.adoptTicket({ space: "collie", task_ref: "ADOPT-1", title: "Ready delivery" });
    const linked = service.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
    const first = receiptFor(linked);
    await service.acceptReceipt(linked.id, first, "/repo/collie");
    const cases = service.ledger.cases.length;
    const decisions = service.ledger.decisions.length;
    await service.acceptReceipt(linked.id, first, "/repo/collie");
    const duplicate = receiptFor(linked, "rc_ready0000002", false);
    await service.acceptReceipt(linked.id, duplicate, "/repo/collie");
    expect(service.ledger.receipts).toHaveLength(1);
    expect(service.ledger.cases).toHaveLength(cases);
    expect(service.ledger.decisions).toHaveLength(decisions);
    expect(coordinated).toBe(1);
    expect(calls.some((call) => call[0] === "accept" || call[0] === "done")).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "queue.json"), "utf8")).tasks[0].state).toBe("ready");
  });

  test("a different receipt for the same ready state is ignored after the Decision settles", async () => {
    const service = new CollieService({
      stateDir: scratch(), ruleset,
      agent: { run: async (args: string[]) => args[0] === "list" ? [] : { ok: true } },
      decide: () => noop("ADOPT-1"),
    });
    const adopted = await service.adoptTicket({ space: "collie", task_ref: "ADOPT-1", title: "Ready delivery" });
    const linked = service.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
    const first = receiptFor(linked);
    await service.acceptReceipt(linked.id, first, "/repo/collie");
    const before = {
      receipts: service.ledger.receipts.length,
      decisions: service.ledger.decisions.length,
      messages: service.ledger.messages.length,
    };
    const duplicate = receiptFor(linked, "rc_ready0000002");
    const result = await service.acceptReceipt(linked.id, duplicate, "/repo/collie");
    expect(result).toEqual({ decision: linked, request: null, message: null });
    expect(service.ledger.receipts).toHaveLength(before.receipts);
    expect(service.ledger.decisions).toHaveLength(before.decisions);
    expect(service.ledger.messages).toHaveLength(before.messages);
  });

  test("a continuation reuses the Task and writes a new Decision without spawning", async () => {
    const dir = scratch();
    const agent = worker();
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run },
      workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.type === "task.ready" ? noop("HAT-42") : spawn(),
    });
    await service.process(event);
    const binding = service.ledger.decisions.find((decision) => decision.run?.task_ref === "HAT-42" && decision.supersedes_ref)!;
    const continuationService = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run }, workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.type === "human.reply" ? {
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
    expect(continuationService.ledger.cases.find((item) => item.message.ref === replied.reply.id)?.message.reply)
      .toMatchObject({ turn_id: "turn-rework", task_ref: "HAT-42" });
    expect(agent.calls.filter((call) => call[0] === "add")).toHaveLength(beforeAdds);
    expect(agent.calls.filter((call) => call[0] === "start").at(-1)?.[1]).toBe("HAT-42");
    expect(continuationService.ledger.receipts.at(-1)?.decision_ref).toBe(continuation.id);
  });

  test("Task archive does not implicitly resolve an independent pending Question", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => args[0] === "list" ? [] : { ref: "ADOPT-1", state: "done" } },
      decide: (job) => job.message.type === "task.ready"
        ? question("Should this become the permanent behavior?", { task_ref: "ADOPT-1", receipt_ref: "rc_ready0000001" })
        : noop("ADOPT-1"),
    });
    const adopted = await service.adoptTicket({ space: "collie", task_ref: "ADOPT-1", title: "Ready delivery" });
    const linked = service.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
    await service.acceptReceipt(linked.id, receiptFor(linked), "/repo/collie");
    const request = service.ledger.requests[0];
    await service.reply({ task_ref: "ADOPT-1", option: "archive", message: "", turn_id: "turn-archive" });
    expect(service.ticketShow({ ticket: "ADOPT-1" }).task_state).toBe("done");
    expect(service.ledger.pendingRequests("2026-12-03T00:00:00Z").map((item) => item.request_id)).toEqual([request.request_id]);
    await service.reply({ request_id: request.request_id, message: "Yes", turn_id: "turn-answer" });
    expect(service.ledger.pendingRequests("2026-12-03T00:00:00Z")).toEqual([]);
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
    expect(approval).toMatchObject({ kind: "approval", action_ref: `${decision.id}:0` });
    await expect(service.deliver(decision.id)).rejects.toThrow("current Approval");
    expect(external).toEqual([]);
    const answered = await service.reply({ request_id: approval.request_id, option: "accept", message: "", turn_id: "turn-approve" });
    expect(external).toHaveLength(1);
    expect(answered.delivery).toMatchObject({ decision_ref: decision.id, action_ref: `${decision.id}:0`, op: "comment", outcome: "commented" });
    expect(service.ledger.history("decision")).toHaveLength(1);
    expect(service.ledger.decisions[0]).toEqual(decision);
    expect(await service.deliver(decision.id)).toEqual(answered.delivery);
    await service.reply({ request_id: approval.request_id, option: "accept", message: "", turn_id: "turn-approve" });
    expect(external).toHaveLength(1);
    const next = await service.process({ ...event, id: "ev_deliverylane1", key: "mr!93@delivery-next" });
    expect(next).toHaveLength(1);
    expect(next[0].decision?.event_ref).toBe("ev_deliverylane1");
    expect(service.ledger.history("decision")).toHaveLength(2);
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
        decide: () => ({ decision: { why: "Needs approval", actions: [{ kind: "emit_command", risk_tags: ["outbound_message"], egress: {
          target: "gitlab", op: "comment", payload_ref: payload,
        } }], run: { kind: "review", task_ref: null } }, request: null, message: null }),
      });
      const [result] = await service.process(event);
      const approval = result.request!;
      if (mode === "snoozed") {
        await service.reply({ request_id: approval.request_id, option: "later", message: "", turn_id: "turn-later", snooze_until: "2999-01-01T00:00:00Z" });
      } else {
        await service.commitCoordinatorResult({ space: "collie", turn_id: "turn-supersede", result: question("New instruction", { supersedes_ref: approval.request_id }) });
      }
      await service.reply({ request_id: approval.request_id, option: "accept", message: "", turn_id: "turn-late-accept" });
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
      ...structuredClone(event), id: `ev_drain${String(n).padStart(4, "0")}`, key: `drain-${n}`,
      object: { ...event.object, id: `mr!${n}` },
      merge: { ...event.merge, lane_key: `mr-review:mr:mr!${n}`, object_key: `mr:mr!${n}` },
    });
    writeFileSync(join(incoming, "02-second.json"), JSON.stringify(source(2)));
    writeFileSync(join(incoming, "01-first.json"), JSON.stringify(source(1)));
    const drained = await service.drain(incoming);
    expect(drained.map((result) => result.decision?.event_ref)).toEqual(["ev_drain0001", "ev_drain0002"]);
    expect(existsSync(join(incoming, "01-first.json.done"))).toBe(true);
    expect(existsSync(join(incoming, "02-second.json.done"))).toBe(true);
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
    const adopted = await first.adoptTicket({ space: "collie", task_ref: "RETRY-1", title: "Retry acceptance" });
    const decision = first.ledger.decisions.find((item) => item.id === adopted.decision_id)!;
    const receipt = receiptFor(decision, "rc_retryaccept1");
    await first.acceptReceipt(decision.id, receipt, "/repo");
    const input = { task_ref: "RETRY-1", receipt_ref: receipt.id, option: "accept", message: "", turn_id: "turn-retry-accept" };
    await expect(first.reply(input)).rejects.toThrow("accept temporarily failed");
    expect(first.ledger.messages.filter((message) => message.type === "human.reply")).toHaveLength(1);

    const restarted = new CollieService({ stateDir: dir, ruleset, agent: { run } });
    const completed = await restarted.reply(input);
    expect(attempts).toBe(2);
    expect(completed.reply.reply.turn_id).toBe(input.turn_id);
    expect(restarted.ledger.messages.filter((message) => message.type === "human.reply")).toHaveLength(1);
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
          evidence: { summary: "ready", details: "tested", commits: { list: [] }, proof: { id: "proof-retry", title: "proof" } } };
      }
      return { ok: true };
    };
    const input = {
      space: "collie", turn_id: "turn-retry-spawn",
      result: { decision: { why: "Spawn once", actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
        title: "Retry spawn", brief_ref: "/tmp/retry.md", base: "current", access: "edit",
      } }], run: { kind: "build", task_ref: null } }, request: null, message: null },
    };
    const first = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } } });
    await expect(first.commitCoordinatorResult(input)).rejects.toThrow("proof temporarily unavailable");
    expect(adds).toBe(1);
    expect(starts).toBe(1);
    const original = first.ledger.decisions.find((decision) => decision.actions.some((action) => action.kind === "spawn_task"))!;
    expect(first.ledger.decisions.some((decision) => decision.supersedes_ref === original.id)).toBe(true);

    const restarted = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } } });
    const completed = await restarted.commitCoordinatorResult(input);
    expect(adds).toBe(1);
    expect(completed.decision?.run.task_ref).toBe("RETRY-2");
    expect(starts).toBe(1);
    // One more show than before: a folder is confirmed against the store that owns the ref.
    expect(shows).toBe(4);
    expect(restarted.ledger.receipts).toHaveLength(1);
    const afterRestart = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } } });
    expect(await afterRestart.commitCoordinatorResult(input)).toEqual(completed);
    expect(adds).toBe(1);
    expect(starts).toBe(1);
    expect(shows).toBe(4);
    await expect(afterRestart.commitCoordinatorResult({ ...input, space: "other" })).rejects.toThrow("different space");
    await expect(afterRestart.commitCoordinatorResult({
      ...input, result: { ...input.result, decision: { ...input.result.decision, why: "Different payload" } },
    })).rejects.toThrow("different CoordinatorResult");
  });

  test("human.reply schema validation rejects malformed snooze and oversized input before persistence", async () => {
    const dir = scratch();
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] } });
    const committed = await service.commitCoordinatorResult({ space: "collie", turn_id: "turn-validation-request", result: question("Choose one") });
    const requestId = committed.request!.request_id;
    const invalid = [
      { option: "later", message: "", turn_id: "turn-missing-snooze" },
      { request_id: requestId, option: "later", message: "", turn_id: "turn-invalid-date", snooze_until: "not-a-date" },
      { request_id: requestId, message: "x".repeat(20_001), turn_id: "turn-too-long" },
    ];
    for (const input of invalid) await expect(service.reply(input)).rejects.toThrow();
    expect(service.ledger.messages.filter((message) => message.type === "human.reply")).toEqual([]);
    const restarted = new CollieService({ stateDir: dir, ruleset, agent: { run: async () => [] } });
    expect(restarted.ledger.pendingRequests("2026-12-03T00:00:00Z").map((request) => request.request_id)).toEqual([requestId]);
    await restarted.reply({ request_id: requestId, message: "Valid answer", turn_id: "turn-valid-answer" });
    expect(restarted.ledger.pendingRequests("2026-12-03T00:00:00Z")).toEqual([]);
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
    const requestId = pending.request!.request_id;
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
      decide: (job) => job.message.type === "task.ready" ? noop("HAT-42") : spawn(),
    });
    await service.process(event);
    const receipt = service.ledger.receipts[0];
    await service.reply({ task_ref: "HAT-42", receipt_ref: receipt.id, option: "accept", message: "", turn_id: "turn-close-task-lane" });
    const next = await service.process({ ...event, id: "ev_nextlane00001", key: "mr!93@next-lane" });
    expect(next).toHaveLength(1);
    expect(service.ledger.decisions.some((decision) => decision.event_ref === "ev_nextlane00001"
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
        evidence: { summary: "continued", details: "tested", commits: { list: [] }, proof: { id: "proof-existing", title: "proof" } } };
    };
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } } });
    const adopted = await service.adoptTicket({ space: "collie", task_ref: "EXISTING-1", title: "Existing", kind: "build" });
    expect(service.ledger.decisions[0].decided_by).toBe("human");
    expect(calls.some((call) => call[0] === "start")).toBe(false);
    const continued = await service.commitCoordinatorResult({
      space: "collie", turn_id: "turn-plain-continuation",
      result: { decision: { why: "Resume existing work", actions: [], run: { kind: "build", task_ref: "EXISTING-1" } }, request: null, message: null },
    });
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
        evidence: { summary: "ready", details: "tested", commits: { list: [] }, proof: { id: "proof-start-retry", title: "proof" } } };
    };
    const input = {
      space: "collie", turn_id: "turn-start-retry",
      result: { decision: { why: "Bind before start", actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
        title: "Start retry", brief_ref: "/tmp/start-retry.md", base: "current", access: "edit",
      } }], run: { kind: "build", task_ref: null } }, request: null, message: null },
    };
    const first = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } } });
    await expect(first.commitCoordinatorResult(input)).rejects.toThrow("start failed after add");
    const original = first.ledger.decisions.find((decision) => decision.actions.some((action) => action.kind === "spawn_task"))!;
    expect(first.ledger.decisions.find((decision) => decision.supersedes_ref === original.id)?.run.task_ref).toBe("START-RETRY-1");
    expect([adds, starts]).toEqual([1, 1]);

    const restarted = new CollieService({ stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } } });
    const completed = await restarted.commitCoordinatorResult(input);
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
        evidence: { summary: "ready", details: "tested", commits: { list: [] }, proof: { id: "proof-receipt-retry", title: "proof" } } };
    };
    const options = {
      stateDir: dir, ruleset, agent: { run }, workspaces: { collie: { folder: "/repo" } },
      decide: (job: Json) => {
        if (job.message.type === "task.ready" && failReady) throw new Error("Coordinator failed after Receipt");
        return noop("RECEIPT-RETRY-1");
      },
    };
    const first = new CollieService(options);
    await first.adoptTicket({ space: "collie", task_ref: "RECEIPT-RETRY-1", title: "Existing" });
    const input = {
      space: "collie", turn_id: "turn-receipt-retry",
      result: { decision: { why: "Continue existing", actions: [], run: { kind: "build", task_ref: "RECEIPT-RETRY-1" } }, request: null, message: null },
    };
    await expect(first.commitCoordinatorResult(input)).rejects.toThrow("Coordinator failed after Receipt");
    expect(starts).toBe(1);
    expect(first.ledger.receipts).toHaveLength(1);
    expect(first.ledger.receipts[0].task.state_changed_at).toBe(new Date(2).toISOString());
    failReady = false;

    const restarted = new CollieService(options);
    const completed = await restarted.commitCoordinatorResult(input);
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
        if (attempts === 1) throw new Error("Coordinator failed after Receipt");
        return noop("RECEIPT-RETRY-1");
      },
    });
    const adopted = await service.adoptTicket({ space: "collie", task_ref: "RECEIPT-RETRY-1", title: "Recover" });
    const linked = service.ledger.decisions.find((decision) => decision.id === adopted.decision_id)!;
    const receipt = receiptFor(linked);
    await expect(service.acceptReceipt(linked.id, receipt, "/repo/collie")).rejects.toThrow("Coordinator failed after Receipt");
    const cases = service.ledger.cases.length;
    const decisions = service.ledger.decisions.length;
    const recovered = await service.acceptReceipt(linked.id, { ...receipt, id: "rc_ready0000002" }, "/repo/collie");
    expect(recovered.decision.actions[0].kind).toBe("noop");
    expect(service.ledger.receipts).toHaveLength(1);
    expect(service.ledger.cases.length).toBe(cases + 1);
    expect(service.ledger.decisions.length).toBe(decisions + 1);
  });

  test("Question Replies use and close the source lane for noop and Chat-only outcomes", async () => {
    for (const mode of ["noop", "message"] as const) {
      const dir = scratch();
      const service = new CollieService({
        stateDir: dir, ruleset, agent: { run: async () => [] },
        decide: (job) => {
          if (job.message.type !== "human.reply") return question("Resolve this Event");
          return mode === "message" ? { decision: null, request: null, message: "Resolved in Chat" } : noop();
        },
      });
      const [pending] = await service.process(event);
      const replied = await service.reply({ request_id: pending.request!.request_id, message: "Done", turn_id: `turn-${mode}-lane` });
      expect(replied.result).not.toBeNull();
      const sourceLane = service.ledger.cases[0].message.lane_key;
      const lane = service.ingress.snapshot().lanes.find(([key]: [string, Json]) => key === sourceLane);
      expect(lane[1].open).toBe(false);
      if (mode === "noop") expect(lane[1].decisionIds).toContain(replied.result.decision.id);
      const next = await service.process({ ...event, id: `ev_${mode}lane0001`, key: `mr!93@${mode}-next` });
      expect(next).toHaveLength(1);
      expect(next[0].request?.prompt).toBe("Resolve this Event");
    }
  });

  test("the Task adapter receives explicit task-store settings for one Space", async () => {
    const dir = scratch();
    const web = join(dir, "web");
    mkdirSync(web, { recursive: true });
    const agent = worker();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({
      everywhere: { tasks: { max_running: 1, start_notes: "install" } },
      spaces: { collie: { tasks: { max_running: 2, base: "release" } } },
    }));
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run }, settingsPath,
      workspaces: { collie: { folder: dir } },
      decide: (job) => job.message.type === "task.ready" ? noop("HAT-42") : spawn(),
    });
    await service.commitCoordinatorResult({
      space: "collie", repodir: web, turn_id: "turn-task-store",
      result: {
        decision: {
          why: "Build the web project", repodir: web,
          actions: [{ kind: "spawn_task", risk_tags: [], spawn: { title: "Web work", brief_ref: "/tmp/brief.md", base: "current", access: "edit" } }],
          run: { kind: "build", task_ref: null },
        },
        request: null, message: null,
      },
    });
    const add = agent.calls.find((call) => call[0] === "add")!;
    expect(add).toContain("--task-store");
    // The folder the Decision named is where the Task runs; it is not a settings layer.
    expect(add[add.indexOf("--folder") + 1]).toBe(web);
    const passed = JSON.parse(add[add.indexOf("--task-store") + 1]);
    // The Space's own values, with Everywhere's where it sets none, and the adapter's defaults.
    expect(passed).toEqual({ max_running: 2, base: "release", start_notes: "install", finish_notes: "" });
    // start is a second adapter process: it resolves nothing itself, so it is told the same values.
    const start = agent.calls.find((call) => call[0] === "start")!;
    expect(JSON.parse(start[start.indexOf("--task-store") + 1])).toEqual(passed);
  });

  test("one Space's max_running never reaches another Space's store", async () => {
    const dir = scratch();
    const agent = worker();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({
      everywhere: { tasks: { max_running: 1 } },
      spaces: { collie: { tasks: { max_running: 5 } }, philip: { tasks: { max_running: 3 } } },
    }));
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: agent.run }, settingsPath,
      workspaces: { collie: { folder: join(dir, "collie") }, philip: { folder: join(dir, "philip") } },
      decide: (job) => job.message.type === "task.ready" ? noop("HAT-42") : spawn(),
    });
    for (const space of ["collie", "philip"] as const) {
      await service.commitCoordinatorResult({
        space, turn_id: `turn-${space}`,
        result: {
          decision: {
            why: `Build ${space}`,
            actions: [{ kind: "spawn_task", risk_tags: [], spawn: { title: `${space} work`, brief_ref: "/tmp/brief.md", base: "current", access: "edit" } }],
            run: { kind: "build", task_ref: null },
          },
          request: null, message: null,
        },
      });
    }
    const values = agent.calls.filter((call) => call[0] === "add").map((call) => JSON.parse(call[call.indexOf("--task-store") + 1]));
    expect(values.map((value) => value.max_running)).toEqual([5, 3]);

    // A Space with no override at all still gets Everywhere's value.
    writeFileSync(settingsPath, JSON.stringify({ everywhere: { tasks: { max_running: 1 } } }));
    const plain = new CollieService({
      stateDir: scratch(), ruleset, agent: { run: agent.run }, settingsPath,
      workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.type === "task.ready" ? noop("HAT-42") : spawn(),
    });
    await plain.commitCoordinatorResult({
      space: "collie", turn_id: "turn-everywhere",
      result: {
        decision: {
          why: "Build the space",
          actions: [{ kind: "spawn_task", risk_tags: [], spawn: { title: "Space work", brief_ref: "/tmp/brief.md", base: "current", access: "edit" } }],
          run: { kind: "build", task_ref: null },
        },
        request: null, message: null,
      },
    });
    const last = agent.calls.filter((call) => call[0] === "add").at(-1)!;
    expect(JSON.parse(last[last.indexOf("--task-store") + 1]).max_running).toBe(1);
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
      if (args[0] === "add") briefs.push(readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"));
      return agent.run(args);
    };
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run }, settingsPath,
      workspaces: { collie: { folder: "/repo/collie" } },
      decide: (job) => job.message.type === "task.ready" ? noop("HAT-42") : spawn(),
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

  test("writing refuses an empty coordinator key and an unknown layer, and clears a text override on an empty value", () => {
    const dir = scratch();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ spaces: { collie: { tasks: { base: "release" } } } }));
    const coordinatorPath = join(dir, "coordinator.json");
    const service = new CollieService({
      stateDir: dir, ruleset, settingsPath, coordinator: { settingsPath: coordinatorPath },
    });
    expect(() => service.writeWorkspaceSetting({
      file: "coordinator", layer: "space", space: "collie", kind: "coordinator", value: "x",
    })).toThrow("a coordinator setting needs a key");
    expect(() => service.writeWorkspaceSetting({
      layer: "project", space: "collie", kind: "task", key: "base", value: "x",
    })).toThrow("unknown layer: project");
    expect(() => service.writeWorkspaceSetting({
      layer: "space", space: "collie", kind: "task", key: "worktrees", value: false,
    })).toThrow("unknown task setting: worktrees");
    service.writeWorkspaceSetting({ layer: "space", space: "collie", kind: "task", key: "base", value: "" });
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).spaces?.collie?.tasks).toBeUndefined();
  });

  test("a token the page pasted moves into the vault and the queue file is taken away", () => {
    const dir = scratch();
    const secretsHome = join(dir, "secrets");
    process.env.COLLIE_SECRETS_HOME = secretsHome;
    const service = new CollieService({ stateDir: dir, ruleset });
    const queue = join(dir, "secrets-write");
    mkdirSync(queue, { recursive: true });
    writeFileSync(join(queue, "0001.json"), JSON.stringify({ name: "gitlab-read", value: "glpat-secret" }));
    writeFileSync(join(queue, "0002.json"), JSON.stringify({ name: "bad name", value: "x" }));

    service.applyPendingSecretWrite();

    const vault = JSON.parse(readFileSync(join(secretsHome, "vault.json"), "utf8"));
    expect(vault.secrets["gitlab-read"]).toBe("glpat-secret");
    // Neither queue file survives: a secret must not linger on disk, applied or not.
    expect(readdirSync(queue)).toEqual([]);
    expect((statSync(join(secretsHome, "vault.json")).mode & 0o777).toString(8)).toBe("600");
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

  test("a role or playbook file is written by the service: create, save, rename, delete", () => {
    const dir = scratch();
    const configDir = join(dir, "config");
    const service = new CollieService({ stateDir: dir, ruleset, configDir });
    const role = (id: string) => `---\nname: "${id}"\ndescription: "${id}"\nversion: 1\n---\n\n# ${id}\n`;
    const file = (name: string) => join(configDir, "roles", name);

    service.writeWorkspaceSetting({ kind: "definition", file: "roles", name: "role-1.md", create: true, text: role("role-1") });
    expect(readFileSync(file("role-1.md"), "utf8")).toContain('name: "role-1"');
    // Creating over an existing file is refused; saving over it is the point of a save.
    expect(() => service.writeWorkspaceSetting({ kind: "definition", file: "roles", name: "role-1.md", create: true, text: role("role-1") }))
      .toThrow("already exists");
    service.writeWorkspaceSetting({ kind: "definition", file: "roles", name: "role-1.md", text: role("role-1").replace("# role-1", "# edited") });
    expect(readFileSync(file("role-1.md"), "utf8")).toContain("# edited");

    // A rename writes the new name and takes the old file away; it will not overwrite another file.
    service.writeWorkspaceSetting({ kind: "definition", file: "roles", name: "role-2.md", create: true, text: role("role-2") });
    expect(() => service.writeWorkspaceSetting({ kind: "definition", file: "roles", name: "role-2.md", from: "role-1.md", text: role("role-1") }))
      .toThrow("already exists");
    service.writeWorkspaceSetting({ kind: "definition", file: "roles", name: "role-3.md", from: "role-1.md", text: role("role-3") });
    expect(existsSync(file("role-1.md"))).toBe(false);
    expect(readFileSync(file("role-3.md"), "utf8")).toContain('name: "role-3"');

    // Deleting takes the file away; deleting it twice says so instead of failing silently.
    service.writeWorkspaceSetting({ kind: "definition", file: "roles", name: "role-3.md", text: null });
    expect(existsSync(file("role-3.md"))).toBe(false);
    expect(() => service.writeWorkspaceSetting({ kind: "definition", file: "roles", name: "role-3.md", text: null }))
      .toThrow("does not exist");

    // The name cannot leave the directory, and the kind is one of the two the service reads.
    expect(() => service.writeWorkspaceSetting({ kind: "definition", file: "roles", name: "../escape.md", text: role("x") }))
      .toThrow("a definition name");
    expect(() => service.writeWorkspaceSetting({ kind: "definition", file: "other", name: "x.md", text: role("x") }))
      .toThrow("roles or playbooks");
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
    const quiet = new CollieService({
      stateDir: off, ruleset, agent: { run: worker().run }, settingsPath: offPath,
      workspaces: { collie: { folder: "/repo/collie" } },
    });
    await quiet.commitCoordinatorResult({ space: "collie", turn_id: "turn-notify-off", result: question("Which one?") });
    expect(notifications(off)).toEqual([]);
    // A new Task still alerts: tasks always do, whatever the Space's level.
    await quiet.commitCoordinatorResult({ space: "collie", turn_id: "turn-notify-task", result: spawn() });
    expect(notifications(off)).toHaveLength(1);

    const silent = scratch();
    const silentPath = join(silent, "settings.json");
    writeFileSync(silentPath, JSON.stringify({ everywhere: { notify: { alerts: false } } }));
    const device = new CollieService({
      stateDir: silent, ruleset, agent: { run: worker().run }, settingsPath: silentPath,
      workspaces: { collie: { folder: "/repo/collie" } },
    });
    await device.commitCoordinatorResult({ space: "collie", turn_id: "turn-notify-silent", result: question("Which one?") });
    await device.commitCoordinatorResult({ space: "collie", turn_id: "turn-notify-silent-task", result: spawn() });
    expect(notifications(silent)).toEqual([]);
  });

  test("the Machines page gets one machine's rows and its health, and a write lands in that layer", async () => {
    const dir = scratch();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ everywhere: { machine: { start_memory: 70 } } }));
    const probes: { file: string; args: string[]; env?: Record<string, string> }[] = [];
    const service = new CollieService({
      stateDir: dir, ruleset, settingsPath,
      runtime: { run: async (file, args, options) => {
        probes.push({ file, args, env: options?.env });
        return JSON.stringify({ health: { at: 1, cores: 8, load: 3.4, cpu: 43, mem_total: 100, mem_used: 60, memory: 60, disk: 80, disks: [] } });
      } },
    });
    const view = await service.machineSettings();
    expect(view.scope).toBe("everywhere");
    expect(view.limits.start_memory).toEqual({ value: 70, source: "everywhere", own: true });
    expect(view.limits.start_load).toEqual({ value: 1, source: "default", own: false });
    expect(view.health).toMatchObject({ cpu: 43, cores: 8 });
    // The probe reads memory with sysctl, so it must be run with a PATH that has /usr/sbin.
    expect(probes[0].file).toBe("python3");
    expect(probes[0].env?.PATH).toContain("/usr/sbin");

    await service.writeWorkspaceSetting({ layer: "machine", machine: "local", kind: "machine", key: "start_memory", value: 50 });
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).machines.local.machine).toEqual({ start_memory: 50 });
    const own = await service.machineSettings({ machine: "local" });
    expect(own.limits.start_memory).toEqual({ value: 50, source: "machine", own: true });
    expect(() => service.writeWorkspaceSetting({
      layer: "space", space: "collie", kind: "machine", key: "start_memory", value: 50,
    })).toThrow("a machine setting is set Everywhere or per machine");
  });
});

describe("the settings snapshot and queued writes", () => {
  test("the snapshot holds every scope, and a write the page could not send is applied on the tick", async () => {
    const dir = scratch();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({
      everywhere: { tasks: { max_running: 1 } },
      spaces: { collie: { tasks: { base: "release" } } },
    }));
    const service = new CollieService({
      stateDir: dir, ruleset, settingsPath,
      workspaces: { collie: { folder: "/repo/collie" }, philip: { folder: "/repo/philip" } },
      runtime: { run: async () => JSON.stringify({ health: { cpu: 12, cores: 4, load: 0.5, memory: 30, mem_total: 100, mem_used: 30, disk: 40, disks: [] } }) },
    });
    await service.refreshSettingsSnapshot();
    const snapshot = JSON.parse(readFileSync(join(dir, "settings-snapshot.json"), "utf8"));
    expect(snapshot.workspace.everywhere.tasks.max_running).toEqual({ value: 1, source: "everywhere", own: true });
    expect(snapshot.workspace.collie.tasks.base).toEqual({ value: "release", source: "space", own: true });
    expect(snapshot.workspace.philip.tasks.base).toEqual({ value: "", source: "default", own: false });
    expect(snapshot.machines.health).toMatchObject({ cpu: 12 });
    expect(snapshot.machines.limits.start_memory).toEqual({ value: 80, source: "default", own: false });

    // A page that could not run the CLI leaves the write for the service.
    mkdirSync(join(dir, "settings-write"), { recursive: true });
    writeFileSync(join(dir, "settings-write", "0000000000001-0001.json"), JSON.stringify({
      layer: "space", space: "collie", kind: "task", key: "max_running", value: 4,
    }));
    await service.applyPendingSettingsWrite();
    expect(readdirSync(join(dir, "settings-write"))).toEqual([]);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).spaces.collie.tasks.max_running).toBe(4);
    await service.refreshSettingsSnapshot();
    const next = JSON.parse(readFileSync(join(dir, "settings-snapshot.json"), "utf8"));
    expect(next.workspace.collie.tasks.max_running).toEqual({ value: 4, source: "space", own: true });
  });
});

describe("every configuration write goes through the service", () => {
  test("a Coordinator runner field is validated there, and clearing one deletes it", () => {
    const dir = scratch();
    const coordinatorPath = join(dir, "coordinator.json");
    writeFileSync(coordinatorPath, JSON.stringify({ everywhere: { coordinator: { cli: "claude", model: "sonnet" } } }));
    const service = new CollieService({
      stateDir: dir, ruleset, configDir: dir, coordinator: { settingsPath: coordinatorPath },
      runtime: { run: async () => "{}" },
    });
    expect(() => service.writeWorkspaceSetting({
      file: "coordinator", layer: "everywhere", kind: "coordinator", key: "cli", value: "pi",
    })).toThrow("CLI must be claude or codex");
    service.writeWorkspaceSetting({ file: "coordinator", layer: "everywhere", kind: "coordinator", key: "effort", value: "xhigh" });
    expect(JSON.parse(readFileSync(coordinatorPath, "utf8")).everywhere.coordinator)
      .toEqual({ cli: "claude", model: "sonnet", effort: "xhigh" });
    service.writeWorkspaceSetting({ file: "coordinator", layer: "everywhere", kind: "coordinator", key: "model", value: "" });
    expect(JSON.parse(readFileSync(coordinatorPath, "utf8")).everywhere.coordinator)
      .toEqual({ cli: "claude", effort: "xhigh" });
  });

  test("ingress sources and clients are written by the service, and a queued batch applies in order", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, ruleset, configDir: dir, runtime: { run: async () => "{}" },
    });
    service.writeWorkspaceSetting({
      layer: "everywhere", kind: "ingress", connection: "gitlab-internal",
      value: { provider: "gitlab", api_base_url: "https://git.n.xiaomi.com/api/v4", token_ref: "gitlab-readonly" },
    });
    expect(JSON.parse(readFileSync(join(dir, "sources.json"), "utf8")))
      .toEqual({
        connections: { "gitlab-internal": { provider: "gitlab", api_base_url: "https://git.n.xiaomi.com/api/v4", token_ref: "gitlab-readonly" } },
        sources: {}, apps: {},
      });
    // One named entry at a time: a source added now does not replace the connection added before.
    service.writeWorkspaceSetting({
      layer: "everywhere", kind: "ingress", source: "miergo-mrs",
      value: { connection: "gitlab-internal", repos: ["olap/miergo"], space: "collie" },
    });
    service.writeWorkspaceSetting({
      layer: "everywhere", kind: "ingress", app: "laptop", value: { key: "collie_sk_abcdefghijklmnopqrstuvwx", space: "collie" },
    });
    const written = JSON.parse(readFileSync(join(dir, "sources.json"), "utf8"));
    expect(written.connections).toEqual({ "gitlab-internal": { provider: "gitlab", api_base_url: "https://git.n.xiaomi.com/api/v4", token_ref: "gitlab-readonly" } });
    expect(written.sources).toEqual({ "miergo-mrs": { connection: "gitlab-internal", repos: ["olap/miergo"], space: "collie" } });
    // An app keeps a hash and a prefix; the key itself never reaches the file.
    expect(written.apps.laptop).toEqual({ space: "collie", key_sha256: createHash("sha256").update("collie_sk_abcdefghijklmnopqrstuvwx").digest("hex"), key_prefix: "collie_sk_abcdef" });
    expect(readFileSync(join(dir, "sources.json"), "utf8")).not.toContain("collie_sk_abcdefghijklmnopqrstuvwx");
    service.writeWorkspaceSetting({ layer: "everywhere", kind: "ingress", source: "miergo-mrs", value: null });
    expect(JSON.parse(readFileSync(join(dir, "sources.json"), "utf8")).sources).toEqual({});

    mkdirSync(join(dir, "settings-write"), { recursive: true });
    writeFileSync(join(dir, "settings-write", "0000000000001-0001.json"), JSON.stringify([
      { layer: "everywhere", kind: "role", role: "reviewer", key: "model", value: "sonnet" },
      { layer: "everywhere", kind: "role", role: "reviewer", key: "effort", value: "high" },
      { layer: "everywhere", kind: "task", key: "max_running", value: 4 },
      { layer: "everywhere", kind: "role", role: "reviewer", key: "model", value: "opus" },
    ]));
    await service.applyPendingSettingsWrite();
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    // In order: the last write for a key wins.
    expect(settings.everywhere.roles.reviewer).toEqual({ model: "opus", effort: "high" });
    expect(settings.everywhere.tasks.max_running).toBe(4);
    expect(readdirSync(join(dir, "settings-write"))).toEqual([]);
  });
});

describe("a tick applies what the page queued", () => {
  test("it writes what it can, refuses the rest, and says so in the snapshot", async () => {
    const dir = scratch();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ everywhere: { tasks: { max_running: 1 } } }));
    const service = new CollieService({
      stateDir: dir, ruleset, configDir: dir, settingsPath,
      agent: { run: async () => ({}) },
      runtime: { run: async () => "{}" },
      workspaces: {},
    });
    mkdirSync(join(dir, "settings-write"), { recursive: true });
    writeFileSync(join(dir, "settings-write", "0000000000001-0001.json"), JSON.stringify([
      { layer: "space", space: "alpha", kind: "task", key: "max_running", value: 4 },
      { layer: "everywhere", kind: "task", key: "worktrees", value: false },
    ]));
    await service.tickTasks();

    expect(readdirSync(join(dir, "settings-write"))).toEqual([]);
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(settings.spaces.alpha.tasks.max_running).toBe(4);
    // The refused key never reaches the file.
    expect(settings.everywhere.tasks.worktrees).toBeUndefined();

    const snapshot = JSON.parse(readFileSync(join(dir, "settings-snapshot.json"), "utf8"));
    expect(snapshot.last_write.ok).toBe(false);
    expect(snapshot.last_write.error).toContain("unknown task setting: worktrees");
    expect(snapshot.last_write.keys).toEqual(["task.max_running", "task.worktrees"]);
    expect(snapshot.workspace.alpha.tasks.max_running).toEqual({ value: 4, source: "space", own: true });
  });
});

describe("the snapshot carries what the Collaboration and Ingress tabs show", () => {
  test("roles, Coordinator and ingress, each with the layer it came from", async () => {
    const dir = scratch();
    const configDir = join(dir, "config");
    mkdirSync(configDir, { recursive: true });
    const settingsPath = join(configDir, "settings.json");
    const coordinatorPath = join(configDir, "coordinator.json");
    writeFileSync(settingsPath, JSON.stringify({ everywhere: { roles: { reviewer: { model: "sonnet" } } } }));
    writeFileSync(coordinatorPath, JSON.stringify({ everywhere: { coordinator: { cli: "codex" } } }));
    writeFileSync(join(configDir, "sources.json"), JSON.stringify({
      sources: { gitlab: { adapter: "gitlab", enabled: true } },
      clients: { native: { token_env: "COLLIE_TOKEN" } },
    }));
    const service = new CollieService({
      stateDir: dir, configDir, ruleset, settingsPath, coordinator: { settingsPath: coordinatorPath },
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
    expect(snapshot.collaboration.coordinator).toEqual({ value: { cli: "codex" }, source: "everywhere", own: true });
    expect(snapshot.collaboration.pushed_from).toBeNull();
    expect(snapshot.ingress).toEqual({
      poll: {}, checks: { connections: {}, repos: {} }, secrets_error: null,
      connections: {},
      sources: { gitlab: { adapter: "gitlab", enabled: true } },
      apps: {},
      legacy_clients: ["native"],
      activity: { sources: {}, clients: {} },
      listener: null,
    });
  });
});
