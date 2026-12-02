import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  coordinatorCliArgs, enqueueCoordinatorJob, runCoordinator, validateProposal,
} from "../plugins/agent/coordinator.ts";
import { CollieService } from "../service/main.ts";
import { coordinatorProgress } from "../lib/inbox-queue.js";

const event = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();
const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const rolePromptRef = resolve(new URL("../templates/coordinator.md", import.meta.url).pathname);
const paths: string[] = [];
const scratch = () => { const path = mkdtempSync(join(tmpdir(), "collie-coordinator-")); paths.push(path); return path; };
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });
const job = {
  id: "ca_1", space: { primary: "alpha" },
  instruction: { role_prompt_ref: rolePromptRef, output_contract: "urn:collie:decision:v1" },
};
const noop = { state: "open", why: "无需动作", actions: [{ kind: "noop", risk_tags: [] }] };

describe("one-shot Coordinator", () => {
  test("uses headless CLI modes with the configured model and effort", () => {
    expect(coordinatorCliArgs({ cli: "codex", model: "gpt-5", effort: "high" }))
      .toEqual(["exec", "--json", "-", "--model", "gpt-5", "-c", 'model_reasoning_effort="high"']);
    expect(coordinatorCliArgs({ cli: "claude", model: "default", effort: "medium" }))
      .toEqual(["-p", "--output-format", "json", "--effort", "medium"]);
  });

  test("passes the role and job to a fresh process and validates its Decision", async () => {
    const calls: any[] = [];
    const result = await runCoordinator(job, { cli: "codex", model: "default" }, {
      run: async (input) => {
        calls.push(input);
        return JSON.stringify({ ...noop, session_id: "session-1" });
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("codex");
    expect(calls[0].input).toContain("ca_1");
    expect(calls[0].input).toContain("# Coordinator");
    expect(calls[0].timeoutMs).toBe(120_000);
    expect(result.session).toBe("session-1");
    expect(result.decision).toMatchObject(noop);
  });

  test("parses a fenced Decision from JSONL output", async () => {
    const body = "```json\n" + JSON.stringify(noop) + "\n```";
    const result = await runCoordinator(job, { cli: "codex" }, {
      run: async () => `${JSON.stringify({ type: "thread.started", thread_id: "thread-1" })}\n${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: body } })}`,
    });
    expect(result.session).toBe("thread-1");
    expect(result.decision).toMatchObject(noop);
  });

  test("同一 space 的一次性 job 串行：后一个等前一个结束", async () => {
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = enqueueCoordinatorJob("queue", async () => {
      order.push("a1");
      await gate.promise;
      order.push("a2");
    });
    const second = enqueueCoordinatorJob("queue", async () => { order.push("b"); });
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["a1", "a2", "b"]);
  });
});

describe("Coordinator Decision validation", () => {
  test("保留有效 decision_ref 续接引用", () => {
    const result = validateProposal({
      decision_ref: "dc_existing01", state: "open", why: "继续已有任务", actions: [],
    }, { space: "alpha", at: "2026-11-18T00:00:00Z" });
    expect(result.decision_ref).toBe("dc_existing01");
  });

  test("waiting 必须带 card；actions 按 decision schema 校验", () => {
    expect(() => validateProposal(
      { state: "waiting", why: "信息不足", actions: [{ kind: "ask", risk_tags: [], ask: { kind: "question", question: "哪个仓库？", options: ["accept"] } }] },
      { space: "alpha", at: "2026-11-18T00:00:00Z" },
    )).toThrow("invalid");

    expect(() => validateProposal(
      { state: "open", why: "动作缺字段", actions: [{ kind: "spawn_task" }] },
      { space: "alpha", at: "2026-11-18T00:00:00Z" },
    )).toThrow("invalid");

    const waiting = validateProposal({
      state: "waiting", why: "信息不足",
      actions: [{ kind: "ask", risk_tags: [], ask: { kind: "question", question: "哪个仓库？", options: ["accept"] } }],
      card: {
        kind: "question", question: "哪个仓库？", options: ["accept"], state: "open",
        created_at: "2026-11-18T00:00:00Z", acked_at: null, answer: null, snooze_until: null, closed_at: null,
      },
    }, { space: "alpha", at: "2026-11-18T00:00:00Z" });
    expect(waiting.state).toBe("waiting");

    const settled = validateProposal({
      state: "settled", why: "不处理", actions: [],
      settled: { at: "2020-01-01T00:00:00Z", by: "human", outcome: "dropped" },
    }, { space: "alpha", at: "2026-11-18T00:00:00Z" });
    expect(settled.settled).toEqual({ at: "2026-11-18T00:00:00Z", by: "coordinator", outcome: "dropped" });
  });

  test("从 actions 投影 priority、hold、policy 和 playbook", () => {
    const selected = validateProposal({
      state: "open", why: "派 feature", playbook: { name: "feature", version: 1 },
      actions: [{ kind: "noop", risk_tags: [] }],
    }, { space: "alpha", at: "2026-11-18T00:00:00Z" });
    expect(selected.playbook).toEqual({ name: "feature", version: 1 });

    const projected = validateProposal({
      state: "open", why: "只从动作投影",
      priority: { value: 9, set_at: "2020-01-01T00:00:00Z" },
      hold: { until: null, reason: "legacy" }, proposal: { draft_ref: "/tmp/legacy.md", summary: "legacy" },
      actions: [
        { kind: "priority", risk_tags: [], priority: { target_task: "COLL-1", value: 2 } },
        { kind: "hold", risk_tags: [], hold: { target_task: "COLL-1", until: null, reason: "action hold" } },
        { kind: "propose_policy", risk_tags: [], rule: { draft_ref: "/tmp/action.md", summary: "action policy" } },
      ],
    }, { space: "alpha", at: "2026-11-18T00:00:00Z" });
    expect(projected.priority).toEqual({ value: 2, set_at: "2026-11-18T00:00:00Z" });
    expect(projected.hold).toEqual({ until: null, reason: "action hold" });
    expect(projected.proposal).toEqual({ draft_ref: "/tmp/action.md", summary: "action policy" });

    const legacyOnly = validateProposal({
      state: "open", why: "旧顶层字段不生效", priority: { value: 0, set_at: "2020-01-01T00:00:00Z" },
      hold: { until: null, reason: "legacy" }, proposal: { draft_ref: "/tmp/legacy.md", summary: "legacy" },
      actions: [{ kind: "noop", risk_tags: [] }],
    }, { space: "alpha", at: "2026-11-18T00:00:00Z" });
    expect(legacyOnly).not.toHaveProperty("priority");
    expect(legacyOnly).not.toHaveProperty("hold");
    expect(legacyOnly).not.toHaveProperty("proposal");
  });
});

describe("service ingress uses one-shot Coordinator", () => {
  const settings = { everywhere: { coordinator: { cli: "codex", model: "default", effort: "high" } } };
  const worker = () => {
    const calls: string[][] = [];
    return { calls, run: async (args: string[]) => {
      if (args[0] !== "list") calls.push(args);
      if (args[0] === "add") return { id: 42, ref: "HAT-42" };
      if (args[0] === "start") return { id: 42, state: "running" };
      if (args[0] === "list") return { tasks: [] };
      return {
        id: 42, key: "HAT-42", state: "ready", started_at: 1_763_664_030_000, ready_at: 1_763_666_480_000,
        evidence: { summary: "完成", details: "- 已复核", commits: { list: [] }, proof: { id: "proof-1", title: "tests passed" } },
      };
    } };
  };

  test("事件由全新 CLI 判断，不需要 live Coordinator terminal", async () => {
    const calls: any[] = [];
    const service = new CollieService({
      stateDir: scratch(), ruleset: structuredClone(ruleset),
      agent: { run: async () => ({ tasks: [] }) },
      workspaces: { collie: { folder: "/repo/collie" } },
      coordinator: {
        settings,
        run: async (input) => { calls.push(input); return JSON.stringify(noop); },
      },
    });
    const decisions = await service.process(event);
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("codex");
    expect(calls[0].args[0]).toBe("exec");
    expect(decisions[0].state).toBe("open");
    expect(decisions[0].run.coordinator_ref).toBeNull();
    expect(service.ledger.decisions.at(-1)!.case_ref).toStartWith("ca_");
  });

  test("spawn_task 仍自动 add + start，不需要人介入", async () => {
    const tasks = worker();
    const spawn = {
      state: "open", why: "自动创建并运行", playbook: { name: "feature", version: 1 }, run: { kind: "build" },
      actions: [{ kind: "spawn_task", risk_tags: [], spawn: { title: "Build", brief_ref: "/pending/brief", base: "current", access: "edit" } }],
    };
    const service = new CollieService({
      stateDir: scratch(), ruleset: structuredClone(ruleset),
      agent: { run: tasks.run }, workspaces: { collie: { folder: "/repo/collie" } },
      coordinator: { settings, run: async () => JSON.stringify(spawn) },
    });
    const decisions = await service.process(event);
    expect(decisions[0].run.task_ref).toBe("HAT-42");
    expect(tasks.calls.map((call) => call[0])).toEqual(["add", "start", "show", "release"]);
  });

  test("thinking Ticket 在 Coordinator 返回前已进入 Todo，最终 Decision 才通知", async () => {
    const dir = scratch();
    const gate = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const service = new CollieService({
      stateDir: dir, ruleset: structuredClone(ruleset),
      agent: { run: async () => ({ tasks: [] }) },
      workspaces: { collie: { folder: "/repo/collie" } },
      coordinator: { settings, run: () => { started.resolve(); return gate.promise; } },
    });
    const pending = service.process(event);
    await started.promise;
    const directory = join(dir, "notifications");
    expect(existsSync(directory)).toBe(false);
    const projected = JSON.parse(readFileSync(join(dir, "queue.json"), "utf8"));
    expect(projected.decisions[0]).toMatchObject({ state: "open", decided_by: "coordinator", actions: [] });
    expect(projected.decisions[0].origin_info.source).toBe("gitlab");
    expect(coordinatorProgress(projected.decisions[0], projected.decisions)).toMatch("Coordinating");
    gate.resolve(JSON.stringify(noop));
    await pending;
    const completed = JSON.parse(readFileSync(join(dir, "queue.json"), "utf8"));
    expect(coordinatorProgress(completed.decisions[0], completed.decisions)).toBeNull();
    expect(readdirSync(directory)).toHaveLength(1);
  });

  test("Event 和 Chat 首次进入 Inbox 各通知一次，重复与重启不重放", async () => {
    const dir = scratch();
    const tasks = worker();
    const service = new CollieService({
      stateDir: dir, ruleset: structuredClone(ruleset),
      agent: { run: tasks.run }, workspaces: { collie: { folder: "/repo/collie" } },
      coordinator: { settings, run: async () => JSON.stringify(noop) },
    });
    await service.process(event);
    await service.process(event);
    const directory = join(dir, "notifications");
    expect(readdirSync(directory)).toHaveLength(1);
    const first = JSON.parse(readFileSync(join(directory, readdirSync(directory)[0]), "utf8"));
    expect(first.title).toBe("New ticket");
    expect(first.body).toContain(event.title);
    const projected = JSON.parse(readFileSync(join(dir, "queue.json"), "utf8"));
    expect(projected.decisions[0].origin_info).toMatchObject({ kind: "event", source: "gitlab", title: event.title });

    const restarted = new CollieService({
      stateDir: dir, ruleset: structuredClone(ruleset),
      agent: { run: tasks.run }, workspaces: { collie: { folder: "/repo/collie" } },
    });
    expect(readdirSync(directory)).toHaveLength(1);
    await restarted.createTicket({ space: "collie", title: "Chat ticket", brief: "Build from chat", kind: "build" });
    expect(readdirSync(directory)).toHaveLength(2);
    const bodies = readdirSync(directory).map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")).body);
    expect(bodies.some((body) => body.startsWith("Chat · Chat ticket"))).toBe(true);
    const queue = JSON.parse(readFileSync(join(dir, "queue.json"), "utf8"));
    expect(queue.decisions.at(-1).origin_info).toMatchObject({ kind: "human", source: "chat", title: "Chat ticket" });
  });

  test("一次性 CLI 失败时返回 waiting Card", async () => {
    const service = new CollieService({
      stateDir: scratch(), ruleset: structuredClone(ruleset),
      agent: { run: async () => ({ tasks: [] }) },
      workspaces: { collie: { folder: "/repo/collie" } },
      coordinator: { settings, run: async () => { throw new Error("CLI unavailable"); } },
    });
    const decisions = await service.process(event);
    expect(decisions[0].state).toBe("waiting");
    expect(decisions[0].card.kind).toBe("question");
    expect(decisions[0].card.question).toContain("Coordinator 执行失败");
    expect(decisions[0].card.question).toContain("CLI unavailable");
  });
});
