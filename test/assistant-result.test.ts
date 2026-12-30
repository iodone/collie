import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coordinate } from "../kernel/assistant.ts";
import { openLedger } from "../plugins/state/ledger.ts";
import { openStateDb } from "../plugins/state/db.ts";
import { humanInput } from "../kernel/input.ts";
import { askOf, questionChoices } from "../protocol/invariants.mjs";

const fixture = await Bun.file(new URL("../protocol/fixtures/input.json", import.meta.url)).json();
const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const paths: string[] = [];
const dirs = new Map<object, string>();
const scratch = () => {
  const path = mkdtempSync(join(tmpdir(), "collie-result-"));
  paths.push(path);
  const ledger = openLedger(openStateDb(path), join(path, "state.db"));
  dirs.set(ledger, path);
  return ledger;
};
/** The same database again: what a restart would see. */
const reopen = (ledger: object) => openLedger(openStateDb(dirs.get(ledger)!), join(dirs.get(ledger)!, "state.db"));
const at = () => new Date("2026-12-03T10:00:00Z");
const noop = () => ({
  why: "记录判断，无需行动",
  actions: [{ kind: "noop", risk_tags: [] }],
  run: { kind: "build", task_ref: null },
});
const envelope = (decision: Record<string, unknown> = noop()) => ({ decision, request: null, message: null });
const dispatchFor = (n: number, origin: "event" | "human" = "event") => {
  const id = `msg_result${String(n).padStart(8, "0")}`;
  const message = origin === "human" ? humanInput({
    id, space: "alpha", key: `human:${n}`, type: "human.turn", title: "Chat",
    dataRef: "/tmp/chat.md", dataDigest: `sha256:${"0".repeat(64)}`, at: at().toISOString(),
  }) : {
    ...structuredClone(fixture), id, key: `result:${n}`, space_candidates: ["alpha"], hops: 0,
  };
  return { kind: "assistant" as const, laneKey: `lane:${n}`, space: "alpha", input: message };
};
const spawn = (access = "edit", object?: { kind: string; id: string }) => ({
  kind: "spawn_task", risk_tags: [],
  spawn: {
    title: "Build", brief_ref: "/tmp/brief.md", base: "main", access, repodir: null,
    acceptance: ["改动已提交"], proof_required: ["commit:*"], ...(object ? { object } : {}),
  },
});
const question = (contextRef: string | null = null) => ({
  kind: "question", prompt: "需要选择哪个目标？", context_ref: contextRef,
  task_ref: null, receipt_ref: null, action_ref: null, supersedes_ref: null,
});

afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });

describe("public kernel AssistantResult", () => {
  test("persists and returns a complete immutable Decision result", async () => {
    const ledger = scratch();
    const result = await coordinate(dispatchFor(1), {
      ledger, ruleset, now: at, decide: () => envelope({
        ...noop(), id: "dc_attacker01", key: "attacker", space: "other", input_ref: "ev_attacker",
        decided_at: "2020-01-01T00:00:00Z", decided_by: "human",
      }),
    });
    expect(result.request).toBeNull();
    expect(result.message).toBeNull();
    expect(result.decision).toMatchObject({
      space: "alpha", origin: "event", decided_by: "assistant",
      why: "记录判断，无需行动", run: { kind: "build", task_ref: null },
      risk: { tags: [], requires_approval: false },
    });
    expect(result.decision.id).toStartWith("dc_");
    expect(result.decision.input_ref).toBe(dispatchFor(1).input.id);
    expect(result.decision).not.toHaveProperty("state");
    expect(ledger.decisions).toEqual([result.decision]);
    expect(() => ledger.append("decision", result.decision)).toThrow("duplicate decision id");
    expect(ledger.history("decision")).toHaveLength(1);
    expect(reopen(ledger).decisions).toEqual([result.decision]);
  });

  test("a receipt cannot spawn a Task: what an input is about decides what may be done with it", async () => {
    const ledger = scratch();
    // The task layer's input: work already under way.
    const receipt = {
      ...structuredClone(fixture), id: "msg_receipt0001", key: "rc_1", source: "collie",
      space_candidates: ["alpha"], hops: 0,
    };
    await expect(coordinate({ kind: "assistant", laneKey: "lane:receipt", space: "alpha", input: receipt }, {
      ledger, ruleset, now: at,
      decide: () => envelope({ why: "再来一个", actions: [spawn()], run: { kind: "build", task_ref: null } }),
    })).rejects.toThrow(/receipt cannot spawn/);

    // The same Decision from a person's input is an ordinary spawn.
    const judged = await coordinate(dispatchFor(2, "human"), {
      ledger, ruleset, now: at,
      decide: () => envelope({ why: "开工", actions: [spawn()], run: { kind: "build", task_ref: null } }),
    });
    expect(judged.decision?.actions[0].kind).toBe("spawn_task");
  });

  test("rejects an all-null result without appending an output fact", async () => {
    const ledger = scratch();
    await expect(coordinate(dispatchFor(2), {
      ledger, ruleset, now: at,
      decide: () => ({ decision: null, request: null, message: null }),
    })).rejects.toThrow("at least one");
    expect(ledger.decisions).toHaveLength(0);
    expect(ledger.asks).toHaveLength(0);
  });

  test("persists an independent Question Request without a Decision", async () => {
    const ledger = scratch();
    const result = await coordinate(dispatchFor(3), {
      ledger, ruleset, now: at,
      decide: () => ({ decision: null, request: question(), message: null }),
    });
    expect(result.decision).toBeNull();
    expect(result.message).toBeNull();
    expect(askOf(result.request)).toMatchObject({ kind: "question", prompt: "需要选择哪个目标？" });
    expect(result.request).toMatchObject({
      space: "alpha", input_ref: dispatchFor(3).input.id,
      decided_by: "assistant", decided_at: at().toISOString(),
    });
    expect(result.request?.id).toStartWith("dc_");
    // An ask is a Decision that asks; it acts on nothing.
    expect(ledger.decisions.filter((item) => !askOf(item))).toHaveLength(0);
    expect(ledger.asks).toEqual([result.request]);
    expect(ledger.pendingAsks(at().toISOString())).toEqual([result.request]);
    ledger.append("input", {
      id: "msg_reply0001", source: "human",
      reply: {
        request_id: result.request?.id, task_ref: null, receipt_ref: null,
        option: "accept", snooze_until: null, message: "", turn_id: "turn-1",
      },
    });
    expect(ledger.inputs[0].reply.request_id).toBe(result.request?.id);
    expect(ledger.pendingAsks(at().toISOString())).toEqual([]);
  });

  test("allows natural language only for human-origin results", async () => {
    const ledger = scratch();
    const chat = await coordinate(dispatchFor(4, "human"), {
      ledger, ruleset, now: at, origin: "human",
      decide: () => ({ decision: null, request: null, message: "已记录。" }),
    });
    expect(chat).toEqual({ decision: null, request: null, message: "已记录。" });
    await expect(coordinate(dispatchFor(5), {
      ledger, ruleset, now: at,
      decide: () => ({ decision: null, request: null, message: "机器消息" }),
    })).rejects.toThrow("human");
  });

  test("continuation appends a new Decision and cannot spawn again", async () => {
    const ledger = scratch();
    const first = await coordinate(dispatchFor(6), {
      ledger, ruleset, now: at,
      decide: () => envelope({
        why: "创建任务", actions: [spawn()], run: { kind: "build", task_ref: null },
      }),
    });
    // A continuation is a person's move: an event would start a new round instead.
    const continued = await coordinate(dispatchFor(7, "human"), {
      ledger, ruleset, now: at,
      decide: () => envelope({
        why: "继续同一任务", actions: [{ kind: "noop", risk_tags: [] }],
        run: { kind: "review", task_ref: "TASK-7" }, supersedes_ref: first.decision.id,
      }),
    });
    expect(continued.decision.id).not.toBe(first.decision.id);
    expect(continued.decision.supersedes_ref).toBe(first.decision.id);
    expect(continued.decision.run).toEqual({ kind: "review", task_ref: "TASK-7" });
    expect(ledger.decisions).toHaveLength(2);
    await expect(coordinate(dispatchFor(8, "human"), {
      ledger, ruleset, now: at,
      decide: () => envelope({
        why: "错误重复创建", actions: [spawn()], run: { kind: "build", task_ref: "TASK-7" },
      }),
    })).rejects.toThrow("continuation cannot spawn_task");
  });

  test("rejects duplicate spawn actions before appending a Decision", async () => {
    const ledger = scratch();
    await expect(coordinate(dispatchFor(9), {
      ledger, ruleset, now: at,
      decide: () => envelope({
        why: "重复创建", actions: [spawn(), spawn()], run: { kind: "build", task_ref: null },
      }),
    })).rejects.toThrow("one spawn_task");
    expect(ledger.decisions).toHaveLength(0);
    expect(ledger.asks).toHaveLength(0);
  });

  test("risk guard appends an Approval Request bound to the exact action", async () => {
    const ledger = scratch();
    const result = await coordinate(dispatchFor(10), {
      ledger, ruleset, now: at,
      decide: () => envelope({
        why: "请求提升权限", actions: [spawn("full")], run: { kind: "build", task_ref: null },
      }),
    });
    expect(result.decision.risk).toEqual({ tags: ["change_permission"], requires_approval: true });
    expect(askOf(result.request)).toMatchObject({ kind: "approval", action_ref: `${result.decision.id}:0` });
    expect(result.request).toMatchObject({
      decided_by: "system", input_ref: result.decision.input_ref, space: "alpha",
    });
    expect(ledger.asks).toEqual([result.request]);
  });

  test("priority guard appends an Approval Request for the priority action", async () => {
    const ledger = scratch();
    const decide = () => envelope({
      why: "调整优先级", run: { kind: "build", task_ref: null },
      actions: [{ kind: "priority", risk_tags: [], priority: { target_task: "TASK-7", value: 1 } }],
    });
    await coordinate(dispatchFor(11), { ledger, ruleset, now: at, decide });
    await coordinate(dispatchFor(12), { ledger, ruleset, now: at, decide });
    const third = await coordinate(dispatchFor(13), { ledger, ruleset, now: at, decide });
    expect(askOf(third.request)).toMatchObject({ kind: "approval", action_ref: `${third.decision.id}:0` });
    expect(askOf(third.request)?.prompt).toContain("priority");
  });

  test("hops overflow returns a Question Request and no dispatchable Decision", async () => {
    const ledger = scratch();
    const dispatch = dispatchFor(14);
    dispatch.input.hops = ruleset.max_hops;
    const result = await coordinate(dispatch, {
      ledger, ruleset, now: at,
      decide: () => envelope({ why: "尝试继续委派", actions: [spawn()], run: { kind: "build", task_ref: null } }),
    });
    expect(result.decision).toBeNull();
    expect(askOf(result.request)).toMatchObject({ kind: "question" });
    expect(result.request?.decided_by).toBe("system");
    expect(askOf(result.request)?.prompt).toContain("9");
    expect(ledger.decisions.filter((item) => !askOf(item))).toHaveLength(0);
  });

  test("active snapshot contains active Tasks and pending Requests, not historical Decisions", async () => {
    const ledger = scratch();
    const questioned = await coordinate(dispatchFor(16), {
      ledger, ruleset, now: at,
      decide: () => ({ decision: null, request: question("ca_context01"), message: null }),
    });
    let active: unknown;
    await coordinate(dispatchFor(17), {
      ledger, ruleset, now: at,
      activeTasks: [
        { ref: "TASK-8", title: "Build active work", state: "running", space: "alpha" },
        { ref: "TASK-9", title: "Finished work", state: "done", space: "alpha" },
      ],
      decide: (job) => { active = job.snapshot.active; return envelope(); },
    });
    expect(active).toEqual([
      {
        decision_id: null, task_ref: "TASK-8", request_id: null, context_ref: null, kind: null,
        goal: "Build active work", detail_ref: null, task_state: "running", covered_revision: null,
      },
      {
        decision_id: null, task_ref: null, request_id: questioned.request?.id, context_ref: "ca_context01", kind: null,
        goal: "需要选择哪个目标？", detail_ref: null, task_state: null, covered_revision: null,
      },
    ]);
  });

  test("a declared revision that an active Task no longer covers marks that Task stale", async () => {
    const ledger = scratch();
    let job: any = null;
    const dispatch = dispatchFor(90);
    dispatch.input.revision = { kind: "git", value: "814d388a", ref: "feat/x" };
    await coordinate(dispatch, {
      ledger, ruleset, now: at,
      activeTasks: [
        { ref: "MATE-1", space: "alpha", state: "ready", title: "Review", start: "95351f8" },
        { ref: "MIER-1", space: "alpha", state: "running", title: "Already covered", start: "814d388a" },
        { ref: "KEEP-1", space: "alpha", state: "running", title: "No revision" },
      ],
      decide: (input) => { job = input; return envelope(); },
    });

    expect(job.message.revision).toEqual({ kind: "git", value: "814d388a", ref: "feat/x" });
    expect(job.snapshot.active.find((item: any) => item.task_ref === "MATE-1").covered_revision)
      .toEqual({ kind: "git", value: "95351f8" });
    expect(job.snapshot.active.find((item: any) => item.task_ref === "KEEP-1").covered_revision).toBeNull();
    // Only the Task whose covered version differs is stale.
    expect(job.snapshot.stale).toEqual([
      { task_ref: "MATE-1", kind: "git", covered: "95351f8", current: "814d388a" },
    ]);
  });

  test("nothing is stale without a declared revision, or across different revision kinds", async () => {
    const ledger = scratch();
    const jobs: any[] = [];
    const activeTasks = [{ ref: "MATE-1", space: "alpha", state: "ready", title: "Review", start: "95351f8" }];
    const withoutRevision = dispatchFor(91);
    delete withoutRevision.input.revision;
    await coordinate(withoutRevision, {
      ledger, ruleset, now: at, activeTasks,
      decide: (job) => { jobs.push(job); return envelope(); },
    });
    const other = dispatchFor(92);
    other.input.revision = { kind: "etag", value: "W/\"abc\"" };
    await coordinate(other, {
      ledger, ruleset, now: at, activeTasks,
      decide: (job) => { jobs.push(job); return envelope(); },
    });

    expect(jobs[0].snapshot.stale).toEqual([]);
    expect(jobs[1].snapshot.stale).toEqual([]);
  });

  test("a stale Task no longer blocks an event: the event starts a new round", async () => {
    const ledger = scratch();
    const dispatch = dispatchFor(95);
    dispatch.input.revision = { kind: "git", value: "814d388a" };
    const activeTasks = [{ ref: "MATE-1", space: "alpha", state: "ready", title: "Review", start: "95351f8" }];

    const result = await coordinate(dispatch, {
      ledger, ruleset, now: at, activeTasks,
      decide: () => envelope({ why: "复审新 commit", actions: [spawn()], run: { kind: "review", task_ref: null } }),
    });

    expect(result.request).toBeNull();
    expect(result.decision?.actions?.[0]?.kind).toBe("spawn_task");
    expect(ledger.asks).toHaveLength(0);
  });

  test("a person continues the only stale Task directly instead of being asked", async () => {
    const ledger = scratch();
    const dispatch = dispatchFor(98, "human");
    dispatch.input.revision = { kind: "git", value: "814d388a" };
    const activeTasks = [{ ref: "MATE-1", space: "alpha", state: "ready", title: "Review", start: "95351f8" }];

    const continued = await coordinate(dispatch, {
      ledger, ruleset, now: at, activeTasks,
      decide: () => envelope(),
    });

    expect(continued.request).toBeNull();
    expect(continued.decision).toMatchObject({
      decided_by: "system", actions: [], run: { kind: "build", task_ref: "MATE-1" },
    });
    expect(continued.decision?.why).toContain("MATE-1");
    expect(ledger.asks).toHaveLength(0);
    expect(ledger.history("context")).toHaveLength(0);
  });

  test("stale candidates are limited to the object the message is about", async () => {
    const ledger = scratch();
    const activeTasks = [
      { ref: "MATE-1", space: "alpha", state: "ready", title: "A", start: "95351f8" },
      { ref: "MATE-2", space: "alpha", state: "ready", title: "B", start: "95351f8" },
    ];
    const taskObjects = {
      "MATE-1": { kind: "mr", id: "olap/sol-datum!90" },
      "MATE-2": { kind: "mr", id: "olap/sol-datum!91" },
    };
    const about = (n: number, id: string) => {
      const dispatch = dispatchFor(n, "human");
      dispatch.input.object = { kind: "mr", id };
      dispatch.input.revision = { kind: "git", value: "814d388a" };
      return dispatch;
    };

    const continued = await coordinate(about(99, "olap/sol-datum!91"), {
      ledger, ruleset, now: at, activeTasks, taskObjects,
      decide: () => envelope(),
    });
    expect(continued.request).toBeNull();
    expect(continued.decision).toMatchObject({ decided_by: "system", actions: [], run: { task_ref: "MATE-2" } });

    // Another object's stale Task does not hijack a message about an object with no stale Task.
    const untouched = await coordinate(about(100, "olap/sol-datum!92"), {
      ledger, ruleset, now: at, activeTasks, taskObjects,
      decide: () => envelope(),
    });
    expect(untouched.request).toBeNull();
    expect(untouched.decision?.run?.task_ref ?? null).toBeNull();
    expect(untouched.decision?.decided_by).not.toBe("system");
  });

  test("continuing another object's stale Task does not bypass the subject object's stale gate", async () => {
    const ledger = scratch();
    const activeTasks = [
      { ref: "MATE-1", space: "alpha", state: "ready", title: "A", start: "95351f8" },
      { ref: "MATE-2", space: "alpha", state: "ready", title: "B", start: "95351f8" },
    ];
    const taskObjects = {
      "MATE-1": { kind: "mr", id: "olap/sol-datum!90" },
      "MATE-2": { kind: "mr", id: "olap/sol-datum!91" },
    };
    const dispatch = dispatchFor(103, "human");
    dispatch.input.object = { kind: "mr", id: "olap/sol-datum!90" };
    dispatch.input.revision = { kind: "git", value: "814d388a" };
    const continued = await coordinate(dispatch, {
      ledger, ruleset, now: at, activeTasks, taskObjects,
      decide: () => envelope({ why: "续接另一个对象", actions: [], run: { kind: "review", task_ref: "MATE-2" } }),
    });
    expect(continued.request).toBeNull();
    expect(continued.decision).toMatchObject({ decided_by: "system", actions: [], run: { task_ref: "MATE-1" } });
    expect(continued.decision?.why).toContain("MATE-1");
  });

  test("a stale Task beside another active Task asks with every candidate instead of continuing one", async () => {
    const ledger = scratch();
    const activeTasks = [
      { ref: "MATE-1", space: "alpha", state: "ready", title: "Stale", start: "95351f8" },
      { ref: "MATE-2", space: "alpha", state: "running", title: "Current", start: "814d388a" },
    ];
    const taskObjects = {
      "MATE-1": { kind: "mr", id: "olap/sol-datum!90" },
      "MATE-2": { kind: "mr", id: "olap/sol-datum!90" },
    };
    const dispatch = dispatchFor(101, "human");
    dispatch.input.object = { kind: "mr", id: "olap/sol-datum!90" };
    dispatch.input.revision = { kind: "git", value: "814d388a" };
    const asked = await coordinate(dispatch, {
      ledger, ruleset, now: at, activeTasks, taskObjects,
      decide: () => envelope({ why: "复审", actions: [spawn()], run: { kind: "review", task_ref: null } }),
    });
    expect(asked.decision).toBeNull();
    expect(askOf(asked.request)).toMatchObject({ kind: "question", task_ref: null });
    const context = ledger.history("context").at(-1);
    expect(context.candidates.map((candidate: any) => candidate.task_ref)).toEqual(["MATE-1", "MATE-2"]);
    expect(questionChoices(context).map((choice: any) => choice.option))
      .toEqual(["continue:MATE-1", "continue:MATE-2"]);
  });

  test("a spawn's declared object scopes the stale gate when the message names none", async () => {
    const ledger = scratch();
    const activeTasks = [{ ref: "MATE-1", space: "alpha", state: "ready", title: "A", start: "95351f8" }];
    const taskObjects = { "MATE-1": { kind: "mr", id: "olap/sol-datum!90" } };
    const dispatch = dispatchFor(102, "human");
    dispatch.input.revision = { kind: "git", value: "814d388a" };
    const result = await coordinate(dispatch, {
      ledger, ruleset, now: at, activeTasks, taskObjects,
      decide: () => envelope({
        why: "Build B", actions: [spawn("edit", { kind: "mr", id: "olap/sol-datum!91" })],
        run: { kind: "build", task_ref: null },
      }),
    });
    expect(result.request).toBeNull();
    expect(result.decision?.decided_by).not.toBe("system");
    expect(result.decision?.actions?.[0]?.kind).toBe("spawn_task");
    expect(result.decision?.run?.task_ref ?? null).toBeNull();
  });

  test("continuing the stale Task, or asking a Question, is accepted as proposed", async () => {
    const ledger = scratch();
    const activeTasks = [{ ref: "MATE-1", space: "alpha", state: "ready", title: "Review", start: "95351f8" }];
    // Continuing, or asking, is what a person does about a stale Task; an event starts a round.
    const withRevision = (n: number) => {
      const dispatch = dispatchFor(n, "human");
      dispatch.input.revision = { kind: "git", value: "814d388a" };
      return dispatch;
    };

    const continued = await coordinate(withRevision(96), {
      ledger, ruleset, now: at, activeTasks,
      decide: () => envelope({ why: "复审新 commit", actions: [], run: { kind: "review", task_ref: "MATE-1" } }),
    });
    expect(continued.decision?.run.task_ref).toBe("MATE-1");

    const questioned = await coordinate(withRevision(97), {
      ledger, ruleset, now: at, activeTasks,
      decide: () => ({ decision: null, request: question(), message: null }),
    });
    expect(questioned.request?.decided_by).toBe("assistant");
    expect(questioned.decision).toBeNull();
  });

  test("priority approval rejects multiple priority actions", async () => {
    const ledger = scratch();
    const decide = () => envelope({
      why: "同时调整两个优先级", run: { kind: "build", task_ref: null },
      actions: [
        { kind: "priority", risk_tags: [], priority: { target_task: "TASK-7", value: 1 } },
        { kind: "priority", risk_tags: [], priority: { target_task: "TASK-8", value: 2 } },
      ],
    });
    await coordinate(dispatchFor(30), { ledger, ruleset, now: at, decide });
    await coordinate(dispatchFor(31), { ledger, ruleset, now: at, decide });
    await expect(coordinate(dispatchFor(32), { ledger, ruleset, now: at, decide }))
      .rejects.toThrow("multiple priority actions");
  });

  test("Request supersession requires an existing same-space target", async () => {
    const ledger = scratch();
    const first = await coordinate(dispatchFor(40), {
      ledger, ruleset, now: at, decide: () => ({ decision: null, request: question(), message: null }),
    });
    const second = await coordinate(dispatchFor(41), {
      ledger, ruleset, now: at,
      decide: () => ({ decision: null, request: { ...question(), supersedes_ref: first.request?.id }, message: null }),
    });
    expect(ledger.pendingAsks(at().toISOString())).toEqual([second.request]);

    const other = dispatchFor(42);
    other.space = "beta";
    other.input.space_candidates = ["beta"];
    await expect(coordinate(other, {
      ledger, ruleset, now: at,
      decide: () => ({ decision: null, request: { ...question(), supersedes_ref: first.request?.id }, message: null }),
    })).rejects.toThrow("current space");
    await expect(coordinate(dispatchFor(43), {
      ledger, ruleset, now: at,
      decide: () => ({ decision: null, request: { ...question(), supersedes_ref: "req_missing01" }, message: null }),
    })).rejects.toThrow("unknown supersedes_ref");
    expect(ledger.asks).toHaveLength(2);
  });

  test("Ledger batch append rolls back every fact when one identity duplicates", () => {
    const ledger = scratch();
    ledger.append("decision", { id: "dc_existing01", space: "alpha" });
    expect(() => ledger.appendMany([
      { kind: "decision", payload: { id: "dc_batch0001" } },
      { kind: "decision", payload: { id: "dc_existing01", space: "alpha" } },
    ])).toThrow("duplicate decision id");
    // The batch left nothing behind: only the fact appended before it is in the history.
    expect(ledger.decisions.map((item) => item.id)).toEqual(["dc_existing01"]);
    expect(ledger.history("decision").map((item) => item.id)).toEqual(["dc_existing01"]);
    expect(reopen(ledger).decisions.map((item) => item.id)).toEqual(["dc_existing01"]);
  });

  test("budget exhaustion returns a system noop without waking the Assistant", async () => {
    const ledger = scratch();
    ledger.append("decision", {
      id: "dc_budget01", origin: "event", input_ref: "ev_budget01", decided_at: "2026-12-03T09:30:00Z",
      occurrence: { object_key: "none:budget01", kind: "none", round: 1, hops: 0 },
    });
    const result = await coordinate(dispatchFor(15), {
      ledger, ruleset: { ...ruleset, budget: { ...ruleset.budget, per_hour: 1 } }, now: at,
      decide: () => { throw new Error("must not wake"); },
    });
    expect(result).toMatchObject({
      request: null, message: null,
      decision: { decided_by: "system", input_ref: dispatchFor(15).input.id, actions: [{ kind: "noop" }] },
    });
    expect(result.decision).not.toHaveProperty("state");
    expect(ledger.decisions).toHaveLength(2);
  });
});

describe("a spawn about an object an active Task already covers", () => {
  const activeTasks = [
    { ref: "SD-2", space: "alpha", state: "ready", title: "评审 sol-datum!90" },
    { ref: "SD-9", space: "alpha", state: "done", title: "别的对象" },
  ];
  const taskObjects = { "SD-2": { kind: "mr", id: "olap/sol-datum!90" } };
  const about = (n: number, id = "olap/sol-datum!90", origin: "event" | "human" = "event") => {
    const dispatch = dispatchFor(n, origin);
    dispatch.input.object = { kind: "mr", id };
    return dispatch;
  };
  const review = () => envelope({ why: "复审这条 MR", actions: [spawn()], run: { kind: "review", task_ref: null } });

  test("a person continues the only active Task instead of spawning beside it", async () => {
    const ledger = scratch();
    const result = await coordinate(about(200, "olap/sol-datum!90", "human"), {
      ledger, ruleset, now: at, activeTasks, taskObjects, decide: () => review(),
    });
    expect(result.request).toBeNull();
    expect(result.decision).toMatchObject({
      decided_by: "system", actions: [], run: { kind: "review", task_ref: "SD-2" },
    });
    expect(result.decision?.why).toContain("SD-2");
    expect(ledger.asks).toHaveLength(0);
    expect(ledger.history("context")).toHaveLength(0);
  });

  test("another object, or a Task that is done, still spawns", async () => {
    const ledger = scratch();
    const result = await coordinate(about(201, "olap/sol-datum!91"), {
      ledger, ruleset, now: at, activeTasks, taskObjects, decide: () => review(),
    });
    expect(result.decision).not.toBeNull();
    expect(result.request).toBeNull();
  });

  test("an event spawns beside the Task it covers: a new round, not a duplicate", async () => {
    const ledger = scratch();
    const result = await coordinate(about(204), {
      ledger, ruleset, now: at, activeTasks, taskObjects, decide: () => review(),
    });
    expect(result.decision?.actions?.[0]?.kind).toBe("spawn_task");
    expect(result.request).toBeNull();
  });

  test("while that Task is running the event is not dispatched at all", async () => {
    const ledger = scratch();
    let asked = 0;
    const result = await coordinate(about(205), {
      ledger, ruleset, now: at, taskObjects,
      activeTasks: [{ ref: "SD-2", space: "alpha", state: "running", title: "评审 sol-datum!90" }],
      decide: () => { asked += 1; return review(); },
    });
    expect(asked).toBe(0);
    expect(result.decision?.decided_by).toBe("system");
    expect(result.decision?.actions?.[0]?.kind).toBe("noop");
    expect(result.decision?.why).toContain("SD-2");
  });

  test("an event that continues a Task is refused", async () => {
    const ledger = scratch();
    await expect(coordinate(about(206), {
      ledger, ruleset, now: at, activeTasks, taskObjects,
      decide: () => envelope({ why: "续接复审", actions: [], run: { kind: "review", task_ref: "SD-2" } }),
    })).rejects.toThrow("an event starts a new round");
  });

  test("continuing that Task is not a duplicate", async () => {
    const ledger = scratch();
    const result = await coordinate(about(202, "olap/sol-datum!90", "human"), {
      ledger, ruleset, now: at, activeTasks, taskObjects,
      decide: () => envelope({ why: "续接复审", actions: [], run: { kind: "review", task_ref: "SD-2" } }),
    });
    expect(result.decision?.run?.task_ref).toBe("SD-2");
    expect(result.request).toBeNull();
  });

  test("a spawn from a Message with no object is gated by the object it declares", async () => {
    const ledger = scratch();
    // A human Message names no object; the spawn has to, or a second Task could never be refused.
    const result = await coordinate(dispatchFor(203, "human"), {
      ledger, ruleset, now: at, activeTasks, taskObjects,
      decide: () => envelope({
        why: "复审这条 MR",
        actions: [spawn("edit", { kind: "mr", id: "olap/sol-datum!90" })],
        run: { kind: "review", task_ref: null },
      }),
    });
    expect(result.request).toBeNull();
    expect(result.decision).toMatchObject({
      decided_by: "system", actions: [], run: { kind: "review", task_ref: "SD-2" },
    });
    expect(ledger.asks).toHaveLength(0);
  });

  test("a pending Request bound to that Task does not make the single Task look like two candidates", async () => {
    const ledger = scratch();
    const asked = await coordinate(dispatchFor(207, "human"), {
      ledger, ruleset, now: at, activeTasks, taskObjects,
      decide: () => ({ decision: null, request: { ...question(), task_ref: "SD-2" }, message: null }),
    });
    expect(askOf(asked.request)?.task_ref).toBe("SD-2");
    expect(ledger.pendingAsks(at().toISOString(), { tasks: activeTasks })).toHaveLength(1);

    const continued = await coordinate(about(208, "olap/sol-datum!90", "human"), {
      ledger, ruleset, now: at, activeTasks, taskObjects, decide: () => review(),
    });
    expect(continued.request).toBeNull();
    expect(continued.decision).toMatchObject({ run: { kind: "review", task_ref: "SD-2" } });
    expect(ledger.asks).toHaveLength(1);
  });

  test("several bound Tasks produce a question with one immutable context payload", async () => {
    const ledger = scratch();
    const twoTasks = [
      { ref: "SD-2", space: "alpha", state: "ready", title: "Review one" },
      { ref: "SD-5", space: "alpha", state: "running", title: "Review two" },
    ];
    const twoObjects = {
      "SD-2": { kind: "mr", id: "olap/sol-datum!90" },
      "SD-5": { kind: "mr", id: "olap/sol-datum!90" },
    };
    const dispatch = about(210, "olap/sol-datum!90", "human");
    dispatch.input.object.url = "https://gitlab.example.com/olap/sol-datum/-/merge_requests/90";
    dispatch.input.revision = { kind: "git", value: "head_sha_2" };
    dispatch.input.data_ref = "/tmp/bound-event.json";
    const asked = await coordinate(dispatch, {
      ledger, ruleset, now: at, activeTasks: twoTasks, taskObjects: twoObjects, decide: () => review(),
    });

    expect(asked.decision).toBeNull();
    expect(asked.request?.decided_by).toBe("system");
    const ask = askOf(asked.request)!;
    expect(ask.kind).toBe("question");
    expect(ask.context_ref).toMatch(/^collie:fact:context:ctx_/);
    expect(ask.task_ref).toBeNull();
    expect(ask).not.toHaveProperty("options");
    expect(asked.request).not.toHaveProperty("options");

    const context = ledger.history("context")[0];
    expect(ask.context_ref).toBe(`collie:fact:context:${context.id}`);
    expect(context).toMatchObject({
      space: "alpha",
      created_at: at().toISOString(),
      object: {
        kind: "mr", id: "olap/sol-datum!90",
        url: "https://gitlab.example.com/olap/sol-datum/-/merge_requests/90",
      },
      event: { revision: { kind: "git", value: "head_sha_2" }, data_ref: "/tmp/bound-event.json" },
    });
    expect(context.candidates).toHaveLength(2);
    expect(context.candidates.map((candidate: any) => [candidate.task_ref, candidate.state]))
      .toEqual([["SD-2", "ready"], ["SD-5", "running"]]);
    for (const candidate of context.candidates) {
      expect(candidate.effect).toMatchObject({
        kind: "continue", task_ref: candidate.task_ref, from_state: candidate.state, to_state: "running",
      });
      expect(typeof candidate.effect.summary).toBe("string");
    }
    expect(context).not.toHaveProperty("options");
    expect(questionChoices(context).map((choice: any) => choice.option)).toEqual(["continue:SD-2", "continue:SD-5"]);
    expect(ledger.decisions.filter((item) => !askOf(item))).toHaveLength(0);
    expect(ledger.pendingAsks(at().toISOString(), { tasks: twoTasks })).toEqual([asked.request]);
  });

  test("several stale Tasks produce a question carrying the event revision and candidate effects", async () => {
    const ledger = scratch();
    const activeTasks = [
      { ref: "MATE-1", space: "alpha", state: "ready", title: "Review one", start: "95351f8" },
      { ref: "MATE-2", space: "alpha", state: "ready", title: "Review two", start: "95351f8" },
    ];
    const dispatch = dispatchFor(211, "human");
    dispatch.input.object = structuredClone(fixture.object);
    dispatch.input.revision = { kind: "git", value: "814d388a" };
    const asked = await coordinate(dispatch, {
      ledger, ruleset, now: at, activeTasks, decide: () => envelope(),
    });

    expect(asked.decision).toBeNull();
    const ask = askOf(asked.request)!;
    expect(ask.context_ref).toMatch(/^collie:fact:context:ctx_/);
    expect(ask.task_ref).toBeNull();
    const context = ledger.history("context")[0];
    expect(context.event).toEqual({ revision: { kind: "git", value: "814d388a" }, data_ref: "/tmp/chat.md" });
    expect(context.object).toMatchObject({ kind: fixture.object.kind, id: fixture.object.id, url: fixture.object.url });
    expect(context.candidates.map((candidate: any) => candidate.task_ref)).toEqual(["MATE-1", "MATE-2"]);
    expect(context.candidates.every((candidate: any) => candidate.effect.to_state === "running")).toBe(true);
    expect(questionChoices(context).map((choice: any) => choice.option)).toEqual(["continue:MATE-1", "continue:MATE-2"]);
    expect(ledger.decisions.filter((item) => !askOf(item))).toHaveLength(0);
  });
});
