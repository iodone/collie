import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STAGE_WORD,
  itemGroup,
  itemNeed,
  itemRef,
  itemStage,
  todoReason,
  taskTarget,
  projectWork,
  taskAgents,
  liveRoles,
  attentionReason,
  workLabel,
  availableActions,
  workSuggestions,
  replySuggestion,
  replyAction,
  taskLifecycle,
  taskTitle,
  originLabel,
  filterBySpace,
} from "../lib/inbox-queue.js";
import { taskArtifacts } from "../core/task-artifacts.js";
import { receiptMarkdown, receiptLabel, receiptTitle, receiptProofRefs } from "../core/task-receipts.js";
import { chatPane, assistantChatTarget } from "../core/spaces.js";
import { tabName } from "../mods/collie-tabs/core/menus.js";
import { taskAgentRows, withTaskParents } from "../mods/collie-agents/core/task-agents.js";
import { statusState, statusWord } from "../core/terminal-status.js";
import { Conversation } from "../mods/collie-chat/core/chat-log.js";
import { suggestionReply } from "../mods/collie-chat/core/decision-card.js";
import { readyTaskRows, readyTasks } from "../core/attention.js";

const makeTask = (ref: string, state: string, extra: Record<string, any> = {}) => ({
  ref, title: `Task ${ref}`, space: "sp", state,
  created_at: "2026-11-13T09:00:00Z", started_at: "2026-11-13T10:00:00Z",
  ready_at: "2026-11-13T11:00:00Z", done_at: "2026-11-13T12:00:00Z", ...extra,
});
const makeRequest = (id: string, extra: Record<string, any> = {}) => ({
  request_id: id, kind: "question", space: "sp", prompt: `Question ${id}`,
  task_ref: null, receipt_ref: null, action_ref: null, created_at: "2026-11-13T10:01:00Z", ...extra,
});

describe("the chat mod's Inbox shell: pure Work projection", () => {
  test("Active Work comes only from Tasks and pending Requests, including orphans and standalone Questions", () => {
    const works = projectWork({
      tasks: [makeTask("COLL-1", "todo"), makeTask("COLL-2", "running")],
      requests: [makeRequest("req_standalone")],
      decisions: [{ id: "dc_history", run: { task_ref: null }, why: "history only" }],
    });
    expect(works.map((work) => work.id)).toEqual(["COLL-1", "COLL-2", "req_standalone"]);
    expect(works.map((work) => itemStage(work))).toEqual(["todo", "working", "needs"]);
    expect(works[2]).toMatchObject({ task: null, request_id: "req_standalone", title: "Question req_standalone" });
    expect(works.some((work) => work.id === "dc_history")).toBe(false);
  });

  test("Requests compose by canonical Task ref and never duplicate Work", () => {
    const works = projectWork({
      tasks: [makeTask("COLL-1", "ready")],
      requests: [makeRequest("req_old", { task_ref: "COLL-1" }), makeRequest("req_new", {
        task_ref: "COLL-1", created_at: "2026-11-13T10:02:00Z",
      })],
    });
    expect(works).toHaveLength(1);
    expect(works[0].id).toBe("COLL-1");
    expect(works[0].request_id).toBe("req_old");
    expect(works[0].requests.map((request) => request.request_id)).toEqual(["req_old", "req_new"]);
  });

  test("a pending Request wins over a done Task and remains Needs you", () => {
    const [work] = projectWork({
      tasks: [makeTask("COLL-1", "done")], requests: [makeRequest("req_done", { task_ref: "COLL-1" })],
      replies: [{ received_at: "2026-11-13T12:01:00Z", reply: { task_ref: "COLL-1", option: "accept" } }],
    });
    expect(itemStage(work)).toBe("needs");
    expect(attentionReason(work)).toBe("decision");
    expect(workLabel(work)).toBe("Needs you · Decision");
    expect(availableActions(work)).toEqual(["reply", "archive"]);
  });

  test("ordinary ready Task plus latest canonical Receipt supports Accept without a Request", () => {
    const [work] = projectWork({
      tasks: [makeTask("COLL-1", "ready")],
      receipts: [
        { id: "rc_other", task: { id: "hat#1" }, received_at: "2026-11-13T11:02:00Z" },
        { id: "rc_old", task: { id: "COLL-1" }, received_at: "2026-11-13T11:00:00Z" },
        { id: "rc_new", task: { id: "COLL-1" }, received_at: "2026-11-13T11:01:00Z" },
      ],
    });
    expect(work.receipt.id).toBe("rc_new");
    expect(itemNeed(work)).toBe("ready");
    expect(itemStage(work)).toBe("needs");
    expect(workLabel(work)).toBe("Needs you · Ready");
    expect(availableActions(work)).toEqual(["accept", "reply", "archive"]);
    expect(workSuggestions(work).map((suggestion) => suggestion.option)).toEqual(["accept", "reply", "archive"]);
    expect(workSuggestions(work).find((suggestion) => suggestion.option === "archive")?.label).toBe("Close");
    expect(replySuggestion(work)).toBe("继续修改：");
    expect(replyAction(work)).toBe("继续修改或再次执行（ready → running）");
  });

  test("ready without a Receipt does not offer Accept", () => {
    const [work] = projectWork({ tasks: [makeTask("COLL-1", "ready")], receipts: [{ id: "rc_wrong", task: { id: "COLL-2" } }] });
    expect(work.receipt).toBeNull();
    expect(availableActions(work)).toEqual(["reply", "archive"]);
  });

  test("pending Request 使用自己的 receipt_ref，而不是更新的 Task Receipt", () => {
    const older = { id: "rc_old", task: { id: "COLL-1" }, received_at: "2026-11-13T11:00:00Z" };
    const newer = { id: "rc_new", task: { id: "COLL-1" }, received_at: "2026-11-13T11:01:00Z" };
    const [work] = projectWork({
      tasks: [makeTask("COLL-1", "ready")],
      requests: [makeRequest("req_review", { task_ref: "COLL-1", receipt_ref: "rc_old" })],
      receipts: [older, newer],
    });
    expect(work.receipt).toEqual(older);
  });

  test("standalone approval and question Requests produce structured render-time Suggestions", () => {
    const [approval, question] = projectWork({ requests: [
      makeRequest("req_approval", { kind: "approval", action_ref: "dc_1:0" }),
      makeRequest("req_question"),
    ] });
    expect(workSuggestions(approval).map((suggestion) => suggestion.option)).toEqual(["accept", "reply", "drop", "archive"]);
    expect(replySuggestion(approval)).toBe("补充授权约束：");
    expect(workSuggestions(question).map((suggestion) => suggestion.option)).toEqual(["answer", "reply", "drop", "archive"]);
    expect(workSuggestions(question).find((suggestion) => suggestion.option === "answer")?.task_ref ?? null).toBeNull();
    expect(workSuggestions(question).some((suggestion) => suggestion.option === "later")).toBe(false);
    expect(replySuggestion(question)).toBe("回答这个选择：");
  });

  test("a question context payload derives continuation choices at render time, never persisted", () => {
    const context = {
      object: { kind: "mr", id: "mr!93" },
      candidates: [
        { task_ref: "T-1", state: "ready", effect: { kind: "continue", task_ref: "T-1", from_state: "ready", to_state: "running", summary: "继续 T-1" } },
        { task_ref: "T-2", state: "running", effect: { kind: "continue", task_ref: "T-2", from_state: "running", to_state: "running", summary: "继续 T-2" } },
      ],
    };
    const [work] = projectWork({ requests: [
      makeRequest("dc_bound", { context_ref: "collie:fact:context:ctx_1", context }),
    ] });
    expect(work.request.context).not.toHaveProperty("options");
    expect(workSuggestions(work).map((suggestion) => suggestion.option))
      .toEqual(["continue:T-1", "continue:T-2", "reply", "drop", "archive"]);
    expect(workSuggestions(work).find((suggestion) => suggestion.option === "continue:T-2"))
      .toMatchObject({ task_ref: "T-2", state: "running", label: "继续 T-2" });

    // The projection's current candidate states filter a Task that already ended.
    const contextWithStates = (states: Record<string, string>) => [
      projectWork({ requests: [makeRequest("dc_bound", {
        context_ref: "collie:fact:context:ctx_1", context, candidate_states: states,
      })] }),
    ][0];
    const [stale] = contextWithStates({ "T-1": "done", "T-2": "running" });
    expect(workSuggestions(stale).map((suggestion) => suggestion.option))
      .toEqual(["continue:T-2", "reply", "drop", "archive"]);
    const [ended] = contextWithStates({ "T-1": "done", "T-2": "done" });
    expect(workSuggestions(ended).map((suggestion) => suggestion.option))
      .toEqual(["reply", "drop", "archive"]);
  });

  test("Task lifecycle and live agents implement the fixed four-stage priority", () => {
    expect(itemStage({ id: "done", task: makeTask("COLL-1", "done"), requests: [] })).toBe("settled");
    expect(itemStage({ id: "blocked", task: makeTask("COLL-1", "ready"), requests: [] }, { blocked: true, driver: true })).toBe("needs");
    expect(itemStage({ id: "review", task: makeTask("COLL-1", "ready"), requests: [] }, { reviewer: true })).toBe("working");
    const reviewing = { id: "review", task: makeTask("COLL-1", "ready"), requests: [] };
    expect(availableActions(reviewing, { reviewer: true })).toEqual(["reply", "archive"]);
    expect(workSuggestions(reviewing, { reviewer: true }).map((suggestion) => suggestion.option)).not.toContain("accept");
    expect(itemStage({ id: "stopped", task: makeTask("COLL-1", "running", { status: "needs", needs: "stopped" }), requests: [] })).toBe("needs");
    expect(itemStage({ id: "running", task: makeTask("COLL-1", "running"), requests: [] })).toBe("working");
    expect(Object.keys(STAGE_WORD)).toEqual(["needs", "todo", "working", "settled"]);
    expect(["todo", "running", "ready", "done"].map((state) => taskLifecycle({ state }))).toEqual(["todo", "running", "ready", "done"]);
  });

  test("idle driver terminals are not active work; only working/blocked roles count", () => {
    const target = { state: "ready", key: { slug: "hat", id: 42 }, live: [] };
    const idle = [{ address: "t140", state: "live", status: "idle", labels: { "herdr.task": "hat#42" } }];
    const live = liveRoles(target, idle);
    expect(live).toEqual({ driver: false, reviewer: false, verifier: false, other: false, blocked: false });
    const reviewing = liveRoles(target, [...idle, { address: "t141", state: "live", status: "working", labels: { "herdr.task": "hat#42", "herdr.role": "reviewer" } }]);
    expect(reviewing.reviewer).toBe(true);
    expect(reviewing.driver).toBe(false);
  });

  test("Settled secondary labels come from final human Replies, never Delivery outcomes", () => {
    for (const [option, label] of [["accept", "Accepted"], ["archive", "Closed"], ["drop", "Dropped"]]) {
      const [work] = projectWork({
        tasks: [makeTask("COLL-1", "done")],
        replies: [{ received_at: "2026-11-13T12:01:00Z", reply: { task_ref: "COLL-1", option } }],
        deliveries: [{ outcome: "merged" }],
      });
      expect(workLabel(work)).toBe(`Settled · ${label}`);
      expect(availableActions(work)).toEqual(["reply"]);
      expect(replySuggestion(work)).toBe("基于这个结果继续：");
    }
    const [noReply] = projectWork({ tasks: [makeTask("COLL-1", "done")], deliveries: [{ outcome: "accepted" }] });
    expect(workLabel(noReply)).toBe("Settled");
  });

  test("blocked, interrupted, Todo and Working keep contextual Reply copy", () => {
    const running = { id: "COLL-1", task: makeTask("COLL-1", "running"), requests: [] };
    expect(workLabel(running, { blocked: true })).toBe("Needs you · Blocked");
    expect(replySuggestion(running, { blocked: true })).toBe("回答问题：");
    expect(workLabel(running, { other: true })).toBe("Working");
    const stopped = { ...running, task: { ...running.task, status: "needs", needs: "stopped" } };
    expect(attentionReason(stopped)).toBe("interrupted");
    expect(replySuggestion(stopped)).toBe("从当前进度继续");
    const todo = { ...running, task: { ...running.task, state: "todo" } };
    expect(replySuggestion(todo)).toBe("立即执行这个任务");
  });

  test("Todo displays dependency and resource reasons", () => {
    expect(todoReason({ task: makeTask("COLL-1", "todo", { depends_on: ["PS-3", "vm:WEB-2"] }) })).toBe("after PS-3, vm:WEB-2");
    expect(todoReason({ task: makeTask("COLL-1", "todo") })).toBe("not started");
    expect(todoReason({ task: makeTask("COLL-1", "todo", { reason: "memory is 92% full" }) })).toBe("memory is 92% full");
    expect(todoReason({ why: "why x" })).toBe("why x");
  });

  test("Origin metadata and Space filtering stay on Work rows", () => {
    const [event, chat] = projectWork({ requests: [
      makeRequest("req_event", { origin_info: { kind: "event", source: "gitlab" } }),
      makeRequest("req_chat", { space: "vm/sp", origin_info: { kind: "human", source: "chat" } }),
    ] });
    expect(originLabel(event)).toBe("GitLab");
    expect(originLabel(chat)).toBe("Chat");
    expect(filterBySpace([event, chat], "current", "sp")).toEqual([event]);
    expect(filterBySpace([event, chat], "vm/sp", "sp")).toEqual([chat]);
    expect(filterBySpace([event, chat], "all", "sp")).toHaveLength(2);
  });

  test("groups use Request and Task timestamps with stable Work id ties", () => {
    const works = projectWork({
      tasks: [
        makeTask("COLL-W-OLD", "running", { started_at: "2026-11-13T10:00:00Z" }),
        makeTask("COLL-W-NEW", "running", { started_at: "2026-11-13T12:00:00Z" }),
        makeTask("COLL-T", "todo"),
        makeTask("COLL-R", "ready"),
        makeTask("COLL-S", "done"),
      ],
      requests: [makeRequest("req_first", { task_ref: "COLL-R" }), makeRequest("req_second", { created_at: "2026-11-13T10:02:00Z" })],
    }).map((work) => ({ ...work, stage: itemStage(work) }));
    const groups = itemGroup(works);
    expect(groups.needs.map((work) => work.id)).toEqual(["COLL-R", "req_second"]);
    expect(groups.todo.map((work) => work.id)).toEqual(["COLL-T"]);
    expect(groups.working.map((work) => work.id)).toEqual(["COLL-W-NEW", "COLL-W-OLD"]);
    expect(groups.settled.map((work) => work.id)).toEqual(["COLL-S"]);
    const tied = ["req_b", "req_a"].map((id) => ({ ...projectWork({ requests: [makeRequest(id)] })[0], stage: "needs" }));
    expect(itemGroup(tied).needs.map((work) => work.id)).toEqual(["req_a", "req_b"]);
  });
});

test("Artifacts 只绑定 artifact.task 与 Task.proof，proof 排第一", () => {
  const task = { ref: "HAT-42", folder: "/repo", machine: "vm", proof: { id: "art-proof", title: "Proof" } };
  const at = (id: string, extra: Record<string, any> = {}) => ({ id, folder: "/repo", machine: "vm", at: 1, ...extra });
  const arts = [
    at("art-explicit-old", { task: "HAT-42" }),
    at("art-explicit-new", { task: "HAT-42", at: 2 }),
    at("art-proof", { at: 0 }),
    at("art-publisher", { versions: [{ publisher: "t88", at: 3 }], at: 3 }),
    at("art-case", { task: "hat-42" }),
    at("art-local", { task: "HAT-42", machine: null }),
    at("art-other-folder", { task: "HAT-42", folder: "/other" }),
  ];
  expect(taskArtifacts(arts, task)).toEqual(["art-proof", "art-explicit-new", "art-explicit-old"]);
  expect(taskArtifacts(arts, { ...task, proof: null })).toEqual(["art-explicit-new", "art-explicit-old"]);
  expect(taskArtifacts(arts, { ...task, ref: "OTHER-1", proof: null })).toEqual([]);
});

test("Receipt view helpers preserve labels, markdown, and proof refs", () => {
  const row = {
    id: "rc_new", task: { id: "HAT-42" }, received_at: "2026-11-21T10:00:00Z", summary: "new", details: "details",
    proof: { id: "proof-rc_new", title: "Proof", refs: ["artifact:proof-rc_new"] },
  };
  expect(receiptTitle(row)).toBe("new");
  expect(receiptLabel({ ...row, number: 7 })).toBe("Receipt #7");
  expect(receiptLabel(row)).toBe("Receipt");
  expect(receiptMarkdown("first\\nsecond")).toBe("first  \nsecond  ");
  expect(receiptMarkdown("first\nsecond")).toBe("first  \nsecond  ");
  expect(receiptProofRefs(row)).toEqual(["artifact:proof-rc_new"]);
});

test("Tab counts include only ready Tasks and exclude blocked live agents", () => {
  const groups = [{ folder: "/repo", tasks: [
    { ref: "COLL-1", state: "todo" }, { ref: "COLL-2", state: "running" },
    { ref: "COLL-3", state: "done" },
    { ref: "COLL-4", state: "ready", live: [{ address: "t4" }], ready_at: 4 },
    { ref: "COLL-5", state: "ready", live: [{ address: "t5" }], ready_at: 5 },
  ] }];
  const rows = readyTaskRows(groups);
  expect(rows.map((row) => row.ref)).toEqual(["COLL-4", "COLL-5"]);
  expect(readyTasks(rows, [{ address: "t4", status: "blocked" }]).map((row) => row.ref)).toEqual(["COLL-5"]);
});

type LayoutNode = {
  id?: string;
  content?: { mod?: string };
  children?: LayoutNode[];
};

test("layout 只保留 collie 自有页面，不再挂 shep 的 Tasks/Assistant 页面", () => {
  const layout: unknown = JSON.parse(
    readFileSync(new URL("../layouts/collie.json", import.meta.url), "utf8"),
  );
  let panel: LayoutNode | undefined;
  let itemBody: LayoutNode | undefined;
  const ids: string[] = [];
  const mods: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    // JSON.parse output is walked by this test only; the fields read below exist in the layout schema.
    const node = value as LayoutNode;
    if (node.id) ids.push(node.id);
    if (typeof node.content?.mod === "string") mods.push(node.content.mod);
    if (node.id === "panel-body") panel = node;
    if (node.id === "collie-item-body") itemBody = node;
    Object.values(node).forEach(visit);
  };
  visit(layout);
  expect(panel?.children?.map((child) => child.id)).toEqual(["files", "changes", "collie", "receipts"]);
  expect(panel?.children?.[3].content).toEqual({ mod: "collie-chat", props: { view: "receipts-panel" } });
  expect(itemBody?.children?.map((child) => child.id)).toEqual([
    "collie-item-term",
    "collie-item-detail",
    "collie-item-receipts",
  ]);
  for (const banned of ["files", "changes", "tasks", "artifacts", "task-pr", "task-browser"]) {
    expect(mods).not.toContain(banned);
  }
  expect(new Set(ids).size).toBe(ids.length);
});

test("item 详情使用固定的 Terminal 与 Detail 布局", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/collie.json", import.meta.url), "utf8"));
  const node = (value: any, id: string): any => value?.id === id ? value
    : (value?.children ?? []).map((child: any) => node(child, id)).find(Boolean) ?? null;
  const item = node(layout, "collie-item");
  const body = node(layout, "collie-item-body");
  expect(item.type).toEqual("column");
  expect(item.children.map((child: any) => child.id)).toEqual(["collie-item-head", "collie-item-body"]);
  expect(item.children[0]).toMatchObject({
    type: "block", size: { px: 127 }, content: { mod: "collie-chat", props: { view: "head" } },
  });
  expect(body.type).toEqual("stack");
  expect(body.children.map((child: any) => child.id)).toEqual(["collie-item-term", "collie-item-detail", "collie-item-receipts"]);
  expect(body.children[0].content).toEqual({ agent: "focused" });
  expect(body.children[1].content).toEqual({ mod: "collie-chat", props: { view: "detail" } });
  expect(body.children[2].content).toEqual({ mod: "collie-chat", props: { view: "receipts" } });
  expect(body.active).toEqual("collie-item-detail");
  const stack = node(layout, "collie");
  expect(stack.type).toEqual("stack");
  expect(stack.children.map((child: any) => child.id)).toEqual(["collie-list", "collie-item"]);
  expect(stack.active).toEqual("collie-list");

});

describe("the chat mod's Inbox shell: navigation targets", () => {
  const receipt = { id: "rc_hat42", task: { id: "HAT-42", space: "collie" } };
  const work = projectWork({
    tasks: [{ ...makeTask("HAT-42", "running"), title: "Implement inbox" }], receipts: [receipt],
  })[0];
  const groups = [{
    folder: "/repo/collie",
    tasks: [{
      id: 42,
      key: "hat#42",
      ref: "HAT-42",
      title: "Implement inbox",
      state: "running",
      live: [{ address: "t88" }],
      agents: [{ address: "t88", log: "/logs/t88.jsonl", at: 1 }],
      proof: { id: "art-proof-0001", title: "Proof" },
      depends_on: ["HAT-41"],
      base_set: true,
    }],
  }];
  const detail = {
    worktree: "/worktrees/collie/inbox",
    branch: "collie",
    base: "main",
    start: "9f2c1ab",
  };

  test("task 目标绑定 receipt 对应的真实 task，并选择 worktree 与 live terminal", () => {
    const target = taskTarget(work,groups, detail);
    expect(target).toMatchObject({
      ref: "HAT-42",
      title: "Implement inbox",
      state: "running",
      folder: "/repo/collie",
      worktree: "/worktrees/collie/inbox",
      terminal: "t88",
      base_set: true,
      agents: [{ address: "t88", log: "/logs/t88.jsonl", at: 1 }],
      proof: { id: "art-proof-0001", title: "Proof" },
      depends_on: ["HAT-41"],
      key: { machine: null, folder: "/repo/collie", slug: "hat", id: 42 },
    });
  });

  test("item terminal 固定 driver，不因 role agent 最后启动而漂移", () => {
    const withHelpers = [{
      ...groups[0],
      tasks: [{ ...groups[0].tasks[0], live: [
        { address: "t90", role: "reviewer", status: "working" },
        { address: "t91", role: "qa", status: "working" },
        { address: "t88", role: "worker", status: "working" },
      ] }],
    }];
    expect(taskTarget(work,withHelpers)?.terminal).toBe("t88");
  });

  test("非 driver role 不抢占 Terminal，保留 reviewer tab 与 ended-driver 历史", () => {
    const task = groups[0].tasks[0];
    const helperOnly = [{
      ...groups[0],
      tasks: [{ ...task, agents: [], live: [{ address: "t90", role: "reviewer", status: "working" }] }],
    }];
    const target = taskTarget(work,helperOnly);
    expect(target?.terminal).toBeNull();
    expect(taskAgents(target, [])).toEqual([{ address: "t90", role: "reviewer", status: "working" }]);

    const endedDriver = [{
      ...groups[0],
      tasks: [{ ...task, live: [{ address: "t90", role: "reviewer", status: "working" }] }],
    }];
    expect(taskTarget(work,endedDriver)?.terminal).toBe("t88");
  });
  test("已完成 reviewer 不保留动态 tab，打开的 terminal 才显示", () => {
    const target = taskTarget(work,groups);
    const terms = [{
      address: "t113", state: "finished", status: null,
      labels: { "herdr.task": "hat#42", "herdr.role": "reviewer" },
    }, {
      address: "t114", state: "live", status: "done",
      labels: { "herdr.task": "hat#42", "herdr.role": "reviewer" },
    }];
    expect(taskAgents(target, terms)).toEqual([{ address: "t114", status: "done", role: "reviewer" }]);
  });

  test("stale terminals from an older Task incarnation do not become Working or role tabs", () => {
    const target = { ...taskTarget(work, groups), created_at: 200 };
    const old = {
      address: "t-old", state: "live", status: "working", created_ms: 100,
      labels: { "herdr.task": "hat#42", "herdr.role": "reviewer" },
    };
    const current = {
      address: "t-current", state: "live", status: "working", created_ms: 200,
      labels: { "herdr.task": "hat#42", "herdr.role": "reviewer" },
    };
    expect(liveRoles(target, [old])).toMatchObject({ driver: false, reviewer: false, verifier: false });
    expect(liveRoles(target, [current]).reviewer).toBe(true);
    expect(taskAgents(target, [old, current])).toMatchObject([{ address: "t-current", role: "reviewer", status: "working" }]);
  });

  test("standalone Request keeps its id; canonical Task refs are never fabricated", () => {
    expect(itemRef({ id: "req_standalone", task_ref: null }, null)).toBe("req_standalone");
    expect(itemRef({ id: "mier-12", task_ref: "mier-12" }, null)).toBe("MIER-12");
    expect(itemRef({ id: "mate-2", task_ref: null }, { ref: "mate-2" })).toBe("MATE-2");
  });

  test("Work only uses a canonical task_ref to find its Task", () => {
    expect(taskTarget(work, groups)).toMatchObject({
      ref: "HAT-42", folder: "/repo/collie", state: "running", terminal: "t88",
    });
    expect(taskTarget({ ...work, task_ref: "hat#42", receipt: null }, groups)).toBeNull();
    expect(taskTarget({ ...work, task_ref: "42", receipt: null }, groups)).toBeNull();
  });

  test("已结束 task 用最后 agent 的 log；远端地址补 machine", () => {
    const remote = [{
      folder: "/repo",
      slug: "hat",
      machine: "vm",
      tasks: [{
        id: 42,
        ref: "HAT-42",
        title: "Done",
        start: "abc",
        agents: [{ address: "t40", log: "/logs/t40.jsonl", agent: "codex" }],
      }],
    }];
    const target = taskTarget(work,remote);
    expect(target).toMatchObject({
      terminal: "vm/t40",
      log: { path: "/logs/t40.jsonl", kind: "codex" },
      machine: "vm",
    });
  });

  test("mismatched canonical Receipt or ambiguous Task has no navigation target", () => {
    expect(taskTarget({ ...work, receipt: { task: { id: "HAT-999" } } }, groups)).toBeNull();
    expect(taskTarget(work, [...groups, ...groups])).toBeNull();
  });
});

describe("chrome / tabs / settings / toasts 自包含（#8）", () => {
  const file = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  // The files #8 rewrote: no shep asset, no shep shared key, no shep settings read.
  const files = [
    "mods/collie-chrome/main.js",
    "mods/collie-tabs/main.js",
    "mods/collie-tabs/assistant.js",
    "mods/collie-tabs/inbox-engine.js",
    "mods/collie-tabs/core/spaces.js",
    "mods/collie-pane-chat/main.js",
    "mods/collie-settings/main.js",
    "mods/collie-artifacts/main.js",
    "mods/collie-artifacts/bar.js",
    "lib/artview.js",
    "mods/collie-chat/lib/artview.js",
    "mods/collie-artifacts/lib/artview.js",
    "mods/collie-artifacts/lib/ui.js",
    "lib/ui.js",
    "mods/collie-chat/lib/ui.js",
    "mods/collie-tabs/lib/ui.js",
    "mods/collie-chrome/lib/ui.js",
    "mods/collie-settings/lib/ui.js",
    "layouts/collie.json",
  ];

  test("每个引用的 mods/<mod>/<file>.svg 都存在", () => {
    const root = new URL("../", import.meta.url);
    for (const path of files) {
      for (const [svg] of file(path).matchAll(/mods\/[\w./-]+\.svg/g)) {
        expect([path, svg, existsSync(new URL(svg, root))]).toEqual([path, svg, true]);
      }
    }
  });

  test("layout 用 herdr 的 workspace-status，不再挂 shep 的 toasts", () => {
    const layout: unknown = JSON.parse(file("layouts/collie.json"));
    const mods: string[] = [];
    const ids: string[] = [];
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(visit);
      if (!value || typeof value !== "object") return;
      const node = value as { id?: string; content?: { mod?: string }; children?: unknown[] };
      if (node.id) ids.push(node.id);
      if (node.content?.mod) mods.push(node.content.mod);
      Object.values(node).forEach(visit);
    };
    visit(layout);
    expect(mods).not.toContain("toasts");
    expect(mods).toContain("workspace-status");
    expect(mods).not.toContain("workspace-status-chat");
    expect(ids).not.toContain("toasts");
    // Collie keeps Herdr's sidebar behavior while routing every New space entry through its picker.
    expect(mods).toContain("collie-spaces");
    expect(mods).toContain("collie-agents");
    expect(mods).toContain("collie-changes");
    expect(mods).toContain("collie-pane-chat");
    expect(mods).not.toContain("pane");
    expect(mods).not.toContain("collie-artifacts");
    expect(mods).not.toContain("task-artifacts");
    for (const gone of ["spaces-chat", "pane-chat", "chat-call", "chat"]) expect(mods).not.toContain(gone);
    expect(ids).not.toContain("chat-call");
  });

});

test("chat logs keep publish commands as tools, never inferred artifact cards", () => {
  const claude = new Conversation("claude");
  claude.feed([{ off: 1, kind: "J", data: JSON.stringify({
    type: "assistant", message: { id: "m1", content: [{ type: "tool_use", name: "Bash", input: { command: "collie-artifact publish ./proof" } }] },
  }) }]);
  const codex = new Conversation("codex");
  codex.feed([{ off: 1, kind: "J", data: JSON.stringify({
    type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: { command: "collie-artifact update art-1 ./proof" } },
  }) }]);
  for (const conversation of [claude, codex]) {
    expect(conversation.items.some((item) => item.kind === "artifact")).toBe(false);
    expect(conversation.items.some((item) => item.kind === "tools")).toBe(true);
  }
});

test("current chat labels retain their terminal machine; old prefixed labels are not normalized", () => {
  expect(chatPane({ address: "vm/t1", labels: { "herdr.chat": "p9" } })).toBe("vm/p9");
  expect(chatPane({ address: "vm/t1", labels: { "herdr.chat": "vm/p9" } })).toBe("vm/vm/p9");
  expect(chatPane({ address: "t1", labels: { "herdr.chat": "p9" } })).toBe("p9");
  expect(tabName("tb12", "Codex")).toBe("Codex");
  expect(tabName("Build", "Codex")).toBe("Build");
});

test("Reply targets the Item Space's Assistant chat, not the focused agent chat", () => {
  const space = { id: "sp1", machine: null, tabs: [{ id: "other" }, { id: "coord" }] };
  const terms = [{ address: "t1", state: "live", labels: {
    "herdr.role": "assistant", "herdr.assistant.space": "sp1",
    "herdr.assistant.tab": "coord", "herdr.chat": "chat-pane",
  } }];
  const panes = [{ pane: "agent-chat", tab: "other", mod: "collie-chat" }, { pane: "chat-pane", tab: "coord", mod: "collie-chat" }];
  expect(assistantChatTarget(space, terms, panes)).toEqual({ pane: "chat-pane", tab: "coord", terminal: "t1" });
  expect(assistantChatTarget({ ...space, id: "other" }, terms, panes)).toBeNull();
  expect(assistantChatTarget(space, [], panes)).toBeNull();

  // A Assistant terminal names its Space; the role label is not always set any more.
  const withoutRole = [{ address: "t1", state: "live", labels: {
    "herdr.assistant.space": "sp1", "herdr.assistant.tab": "coord", "herdr.chat.slot": "coord-sp1-abc",
  } }];
  expect(assistantChatTarget(space, withoutRole, panes)).toEqual({ pane: "chat-pane", tab: "coord", terminal: "t1" });

  // Herdr loads tabs lazily: a Assistant whose tab nobody opened has no pane, and Reply says
  // which tab to open instead of reporting nothing.
  expect(assistantChatTarget(space, withoutRole, [])).toEqual({ pane: null, tab: "coord", terminal: "t1" });
  expect(assistantChatTarget(space, withoutRole, [{ pane: "agent-chat", tab: "other", mod: "collie-chat" }]))
    .toEqual({ pane: null, tab: "coord", terminal: "t1" });
  // A Assistant's chat is fixed: the pane its terminal names with herdr.chat, even when the tab
  // holds another chat pane.
  const named = [{ address: "t1", state: "live", labels: {
    "herdr.assistant.space": "sp1", "herdr.assistant.tab": "coord", "herdr.chat": "my-chat",
  } }];
  const twoChats = [{ pane: "other-chat", tab: "coord", mod: "collie-chat" }, { pane: "my-chat", tab: "coord", mod: "collie-chat" }];
  expect(assistantChatTarget(space, named, twoChats)).toEqual({ pane: "my-chat", tab: "coord", terminal: "t1" });
  // Terminal mode: the label is cleared and the chat pane is closed, so there is nothing to find
  // and the caller switches the Assistant back to Chat.
  expect(assistantChatTarget(space, [{ address: "t1", state: "live", labels: {
    "herdr.assistant.space": "sp1", "herdr.assistant.tab": "coord", "herdr.chat": "gone-chat",
  } }], twoChats)).toEqual({ pane: "other-chat", tab: "coord", terminal: "t1" });
  expect(assistantChatTarget(space, [{ address: "t1", state: "live", labels: {
    "herdr.assistant.space": "sp1", "herdr.assistant.tab": "coord",
  } }], [])).toEqual({ pane: null, tab: "coord", terminal: "t1" });

  // A task terminal in the same Space carries herdr.space and herdr.tab: it is not a Assistant,
  // and taking its tab is how Reply jumped to a task's tab instead of the Assistant's.
  const taskTerminal = [{ address: "t9", state: "live", labels: {
    "herdr.space": "sp1", "herdr.tab": "task-tab", "herdr.task": "MATE-5",
  } }];
  expect(assistantChatTarget(space, taskTerminal, panes)).toBeNull();
  expect(assistantChatTarget(space, [...taskTerminal, ...terms], panes))
    .toEqual({ pane: "chat-pane", tab: "coord", terminal: "t1" });

  // A terminal that names another Space is never this Space's Assistant.
  expect(assistantChatTarget(space, [{ address: "t1", state: "live", labels: {
    "herdr.assistant.space": "sp9", "herdr.assistant.tab": "coord",
  } }], panes)).toBeNull();
});

test("render-time Suggestions produce Request/Reply drafts, not commands", () => {
  const work = {
    id: "COLL-955", task_ref: "COLL-955", request_id: "req_1",
    request: { request_id: "req_1" }, receipt: { id: "rc_1" },
  };
  const suggestion = { option: "reply", label: "继续修改", message: "继续修改：补充边界测试", description: "保留当前交付" };
  const draft = suggestionReply(work, suggestion);
  expect(draft).toContain("Task：@COLL-955");
  expect(draft).toContain("Request：req_1");
  expect(draft).toContain("Receipt：rc_1");
  expect(draft).toContain("继续修改：补充边界测试");
  expect(draft).toContain("保留当前交付");
  expect(draft).not.toContain("--option");
  expect(suggestionReply(work)).toBe("Task：@COLL-955\nRequest：req_1\nReceipt：rc_1\n\n");
});

describe("mods/collie-agents Task terminals that outlived their launcher", () => {
  const driver = (over: Record<string, unknown> = {}) => ({
    address: "t182", state: "live", parent: "t11x", name: "driver-coll2-1",
    status: { app: "codex", state: "working" }, program: { name: "codex" },
    labels: { "herdr.task": "work-system-weaver-projects-collie#1", "herdr.task.space": "sp1", "herdr.assistant": "tab1" },
    ...over,
  });
  const assistant = (over: Record<string, unknown> = {}) => ({
    address: "t183", state: "live", name: "assistant",
    labels: { "herdr.role": "assistant", "herdr.assistant.tab": "tab1", "herdr.assistant.space": "sp1" },
    ...over,
  });

  test("a Driver whose launcher is gone hangs under the Assistant of its tab", () => {
    const all = withTaskParents([driver(), assistant()]);
    expect(all.find((t) => t.address === "t182")!.parent).toBe("t183");
    // The Assistant is listed, so the Driver nests under it instead of getting a row.
    expect(taskAgentRows(all, new Set(["t183"]), new Set(), new Map())).toHaveLength(0);
    // A sidebar too narrow to draw a tree shows no subrows: then it needs a row of its own.
    expect(taskAgentRows(all, new Set(["t183"]), new Set(), new Map(), false)).toHaveLength(1);
  });

  test("a live parent, a non-Task terminal and a missing Assistant are left alone", () => {
    expect(withTaskParents([driver({ parent: "t183" }), assistant()]).find((t) => t.address === "t182")!.parent).toBe("t183");
    expect(withTaskParents([driver({ labels: {} }), assistant()]).find((t) => t.address === "t182")!.parent).toBe("t11x");
    expect(withTaskParents([driver()]).find((t) => t.address === "t182")!.parent).toBe("t11x");
    // A Assistant that already reports to the Driver would close a loop: no re-parenting.
    expect(withTaskParents([driver(), assistant({ parent: "t182" })]).find((t) => t.address === "t182")!.parent).toBe("t11x");
    // No Assistant left to hang it under: it still gets a row of its own.
    const rows = taskAgentRows(withTaskParents([driver()]), new Set(), new Set(), new Map([["sp1", "collie"]]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ address: "t182", pane: null, space: "sp1", space_name: "collie", status: "working", pinned: false });
  });

  test("listed, pane-owned, parented, non-Task and dead terminals get no row", () => {
    const all = withTaskParents([driver(), assistant()]);
    expect(taskAgentRows(all, new Set(["t182"]), new Set(), new Map())).toHaveLength(0);
    expect(taskAgentRows(all, new Set(), new Set(["t182"]), new Map())).toHaveLength(0);
    expect(taskAgentRows(withTaskParents([driver({ labels: {} })]), new Set(), new Set(), new Map())).toHaveLength(0);
    expect(taskAgentRows(withTaskParents([driver({ state: "finished" })]), new Set(), new Set(), new Map())).toHaveLength(0);
  });

  test("status survives the host's object form, and an error reads as blocked", () => {
    expect(statusState({ status: { app: "codex", state: "working" } })).toBe("working");
    expect(statusState({ status: "done" })).toBe("done");
    expect(statusState({ status: null })).toBeNull();
    expect(statusWord({ status: { app: "codex", state: "working" } })).toBe("working");
    expect(statusWord({ status: "done" })).toBe("done");
    expect(statusWord({ status: { state: "error" } })).toBe("blocked");
    expect(statusWord({ status: null })).toBe("idle");
  });
});

