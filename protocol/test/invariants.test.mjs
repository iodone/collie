import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyGuard,
  approvalError,
  assertRulesetGuard,
  checkBudget,
  checkInputAcceptable,
  checkHops,
  checkPriorityChange,
  askOf,
  isFinalReply,
  judgeProgress,
  mootAsk,
  nextHops,
  pendingAsk,
  priorityChanges,
  questionChoices,
  questionOptionId,
} from "../invariants.mjs";
import { questionChoices as renderQuestionChoices } from "../../lib/inbox-queue.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, "..", "fixtures");
const fixture = async (name) => JSON.parse(await readFile(join(fixturesDir, `${name}.json`), "utf8"));
const clone = (value) => structuredClone(value);

const decisionFixture = await fixture("decision");
const requestFixture = await fixture("request");
const replyFixture = await fixture("reply");
const ruleset = await fixture("ruleset");
const NOW = "2026-11-13T12:00:00Z";
const minutesAgo = (n) => new Date(Date.parse(NOW) - n * 60000).toISOString();
const hoursAgo = (n) => new Date(Date.parse(NOW) - n * 3600000).toISOString();

/** A Decision that asks the person something. */
function askWith(overrides = {}) {
  const { ask, ...rest } = overrides;
  return {
    ...clone(decisionFixture),
    id: "dc_ask0000000001",
    why: "需要选择哪个目标？",
    actions: [{
      kind: "ask", risk_tags: [],
      ask: {
        kind: "question", prompt: "需要选择哪个目标？", context_ref: null,
        task_ref: null, receipt_ref: null, action_ref: null, ...(ask ?? {}),
      },
    }],
    run: { kind: "build", task_ref: null },
    supersedes_ref: null,
    ...rest,
  };
}

function replyWith(requestId, overrides = {}) {
  const message = clone(replyFixture);
  message.reply = { ...message.reply, request_id: requestId, ...overrides };
  return message;
}

function approvalWith(decision = decisionFixture, ask = {}) {
  return askWith({ ask: { kind: "approval", action_ref: `${decision.id}:0`, ...ask } });
}

// ── Final Reply / pending Request ─────────────────────────────

test("final Reply 只接受非 later 的结构化 option，正文不算结算", () => {
  assert.equal(isFinalReply(replyWith("req_scope01", { option: "accept", message: "" })), true);
  assert.equal(isFinalReply(replyWith("req_scope01", { option: "continue:T-1", message: "" })), true);
  assert.equal(isFinalReply(replyWith("req_scope01", { option: null, message: "  保持兼容  " })), false);
  assert.equal(isFinalReply(replyWith("req_scope01", { option: "", message: "保持兼容" })), false);
  assert.equal(isFinalReply(replyWith("req_scope01", { option: null, message: "  \n" })), false);
  assert.equal(isFinalReply({ source: "gitlab", reply: replyFixture.reply }), false);
});

test("later 永远不是 final，即使同时带正文", () => {
  const later = replyWith("req_scope01", {
    option: "later",
    message: "下午再处理",
    snooze_until: minutesAgo(-60),
  });
  assert.equal(isFinalReply(later), false);
});

test("pending ask 只认匹配它 id 的最终 Reply", () => {
  const ask = askWith();
  assert.equal(pendingAsk(ask, [ask], [], NOW), true);
  assert.equal(pendingAsk(ask, [ask], [replyWith("dc_other00000001", { option: "accept" })], NOW), true);
  assert.equal(pendingAsk(ask, [ask], [replyWith(ask.id, { option: "accept", message: "" })], NOW), false);
  assert.equal(pendingAsk(ask, [ask], [replyWith(ask.id, { option: null, message: "答案" })], NOW), true);
  assert.equal(pendingAsk(ask, [ask], [replyWith(ask.id, { option: "continue:T-1", message: "" })], NOW), false);
});

test("question option id 从候选 Task ref 派生，payload 里没有 options", () => {
  const context = {
    id: "ctx_1",
    object: { kind: "mr", id: "mr!93", url: "https://example.test/mr/93" },
    event: { revision: { kind: "git", value: "abc123" }, data_ref: "/tmp/ev.json" },
    candidates: [
      { task_ref: "SD-2", state: "ready", effect: { kind: "continue", task_ref: "SD-2", to_state: "running", summary: "继续 SD-2（ready）" } },
      { task_ref: "SD-5", state: "running", effect: { kind: "continue", task_ref: "SD-5", to_state: "running", summary: "继续 SD-5（running）" } },
    ],
  };
  assert.equal(questionOptionId("SD-2"), "continue:SD-2");
  const choices = questionChoices(context);
  assert.deepEqual(choices.map((choice) => choice.option), ["continue:SD-2", "continue:SD-5"]);
  assert.deepEqual(choices.map((choice) => choice.task_ref), ["SD-2", "SD-5"]);
  assert.deepEqual(choices.map((choice) => choice.state), ["ready", "running"]);
  assert.equal(choices[0].label, "继续 SD-2（ready）");
  assert.equal(choices[0].effect.to_state, "running");
  assert.equal(Object.hasOwn(context, "options"), false);
  assert.equal(choices.every((choice) => !Object.hasOwn(choice, "persisted")), true);

  assert.deepEqual(questionChoices({ candidates: [] }, "T-9").map((choice) => choice.option), ["continue:T-9"]);
  // A question with neither candidates nor a Task is independent: it derives a plain answer option.
  assert.deepEqual(questionChoices(null, null).map((choice) => choice.option), ["answer"]);
  assert.equal(questionChoices(null, null)[0].task_ref, null);
  assert.deepEqual(renderQuestionChoices(null, null), questionChoices(null, null));
  // A candidate whose Task already ended is not offered; all ended leaves no choice.
  assert.deepEqual(questionChoices(context, null, { "SD-2": "done" }).map((choice) => choice.option), ["continue:SD-5"]);
  assert.deepEqual(questionChoices(context, null, { "SD-2": "done", "SD-5": "done" }), []);
  assert.deepEqual(questionChoices(null, "T-9", { "T-9": "done" }), []);
  // The Inbox renderer derives the same choices by the same rule.
  assert.deepEqual(renderQuestionChoices(context), choices);
  assert.deepEqual(renderQuestionChoices(context, null, { "SD-2": "done" }), questionChoices(context, null, { "SD-2": "done" }));
  assert.deepEqual(renderQuestionChoices({ candidates: [] }, "T-9"), questionChoices({ candidates: [] }, "T-9"));
});

test("moot question：已知活跃 Task 不被历史关闭 Reply 误判为 done", () => {
  const bound = askWith({ ask: { kind: "question", task_ref: "T-1" } });
  const archive = replyWith(null, { task_ref: "T-1", option: "archive" });
  // The Task list knows T-1 is still running: a persisted closing reply whose command failed
  // must not moot the question or close the Task.
  assert.equal(mootAsk(bound, { tasks: [{ ref: "T-1", state: "running" }], replies: [archive] }), false);
  assert.equal(mootAsk(bound, { tasks: [{ ref: "T-1", state: "running" }], replies: [archive], before: NOW }), false);
  // Without a Task list the closing reply is still the only evidence of finalization.
  assert.equal(mootAsk(bound, { replies: [archive] }), true);
});

test("moot question：没有 input_ref 的系统 question 按 occurrence 的对象结束", () => {
  const asked = askWith({
    id: "dc_hops00000001", input_ref: null,
    occurrence: { object_key: "mr:mr!93", kind: "mr", round: 1, hops: 9 },
  });
  const closed = { id: "ev_closed", object: { kind: "mr", id: "mr!93" }, state: "closed", received_at: "2026-11-13T11:00:00Z" };
  assert.equal(mootAsk(asked, { inputs: [closed] }), true);
  assert.equal(mootAsk(asked, { inputs: [] }), false);
});

test("moot question：绑定 Task done 或所有候选 Task done 后不再 pending", () => {
  const bound = askWith({ ask: { kind: "question", task_ref: "T-1" } });
  assert.equal(mootAsk(bound, { tasks: [{ ref: "T-1", state: "running" }] }), false);
  assert.equal(mootAsk(bound, { tasks: [{ ref: "T-1", state: "done" }] }), true);
  assert.equal(pendingAsk(bound, [bound], [], NOW, { tasks: [{ ref: "T-1", state: "done" }] }), false);

  const context = {
    object: { kind: "mr", id: "mr!93" },
    candidates: [{ task_ref: "T-1" }, { task_ref: "T-2" }],
  };
  const multi = askWith({ ask: { kind: "question", context_ref: "collie:fact:context:ctx_1" } });
  assert.equal(mootAsk(multi, { context, tasks: [{ ref: "T-1", state: "done" }, { ref: "T-2", state: "ready" }] }), false);
  assert.equal(mootAsk(multi, { context, tasks: [{ ref: "T-1", state: "done" }, { ref: "T-2", state: "done" }] }), true);

  // Closing the bound Task through a Task-level human Reply also settles the question as moot.
  assert.equal(mootAsk(bound, { replies: [replyWith(null, { task_ref: "T-1", option: "archive" })] }), true);
  // A reply answering another ask never proves the Task is done on its own: a late answer is history.
  assert.equal(mootAsk(bound, { replies: [replyWith("dc_other00000001", { task_ref: "T-1", option: "archive" })] }), false);
});

test("moot question：无 context、无 task_ref 的独立 question 随提问来源对象结束", () => {
  const independent = askWith({ input_ref: "ev_source" });
  const source = { id: "ev_source", object: { kind: "mr", id: "mr!93" }, received_at: "2026-11-13T10:00:00Z" };
  const closed = { id: "ev_closed", object: { kind: "mr", id: "mr!93" }, state: "closed", received_at: "2026-11-13T11:00:00Z" };
  assert.equal(mootAsk(independent, { inputs: [source, closed] }), true);
  assert.equal(mootAsk(independent, { inputs: [source] }), false);
  assert.equal(pendingAsk(independent, [independent], [], NOW, { inputs: [source, closed] }), false);
});

test("moot question：before 截止点区分已结算与 moot 后迟到回复", () => {
  const bound = askWith({ ask: { kind: "question", task_ref: "T-1" } });
  const doneAt = (at) => ({ ref: "T-1", state: "done", done_at: at });
  // Done after the reply: the reply settled the ask while it was pending.
  assert.equal(mootAsk(bound, { tasks: [doneAt("2026-11-13T12:00:01Z")], before: "2026-11-13T12:00:00Z" }), false);
  // Done before the reply: the reply is history on an already moot ask.
  assert.equal(mootAsk(bound, { tasks: [doneAt("2026-11-13T11:59:59Z")], before: "2026-11-13T12:00:00Z" }), true);
  // A Task-level archive reply before the answer also moots it.
  const archive = { ...replyWith(null, { task_ref: "T-1", option: "archive" }), received_at: "2026-11-13T11:00:00Z" };
  assert.equal(mootAsk(bound, { replies: [archive], before: "2026-11-13T12:00:00Z" }), true);
  // A task-scoped question answered with archive settles while pending: its own reply is not moot evidence.
  const answer = replyWith(bound.id, { task_ref: "T-1", option: "archive", message: "" });
  assert.equal(mootAsk(bound, {
    replies: [answer], tasks: [doneAt("2026-11-13T12:00:01Z")], before: answer.received_at,
  }), false);
  // A comment recorded in the same millisecond as the closing answer does not hide its settlement.
  const comment = { ...replyWith(bound.id, { task_ref: "T-1", option: null, message: "note" }), received_at: answer.received_at };
  assert.equal(mootAsk(bound, {
    replies: [comment, answer], tasks: [doneAt(answer.received_at)], before: answer.received_at,
  }), false);
});


test("moot question：无 context 的 task-scoped question 随绑定 Task 的对象结束，迟到回复不撤销 moot", () => {
  const bound = askWith({ ask: { kind: "question", task_ref: "T-1" }, input_ref: null });
  const taskObjects = { "T-1": { kind: "mr", id: "mr!93" } };
  const tasks = [{ ref: "T-1", state: "running" }];
  const closed = [{
    id: "ev_closed", object: { kind: "mr", id: "mr!93" }, state: "closed", received_at: "2026-11-13T11:00:00Z",
  }];
  assert.equal(mootAsk(bound, { tasks, taskObjects, inputs: closed }), true);
  assert.equal(mootAsk(bound, { tasks, taskObjects, inputs: [], deliveries: [] }), false);
  // The object came from the input that raised the question when no Task object index is given.
  const fromEvent = askWith({ ask: { kind: "question", task_ref: "T-1" }, input_ref: "ev_source" });
  assert.equal(mootAsk(fromEvent, {
    tasks,
    inputs: [
      { id: "ev_source", object: { kind: "mr", id: "mr!93" }, received_at: "2026-11-13T10:00:00Z" },
      ...closed,
    ],
  }), true);
  // A closed object makes the question moot only for replies that arrive after it ended.
  assert.equal(mootAsk(bound, { tasks, taskObjects, inputs: closed, before: "2026-11-13T12:00:00Z" }), true);
  assert.equal(mootAsk(bound, { tasks, taskObjects, inputs: closed, before: "2026-11-13T10:00:00Z" }), false);
  // A bound Task's own object (from its Decision) is enough when no Task object index is given.
  const boundDecision = { ...clone(decisionFixture), id: "dc_spawn00001", run: { task_ref: "T-1", kind: "build" },
    occurrence: { ...clone(decisionFixture).occurrence, object_key: "mr:mr!93", kind: "mr" } };
  assert.equal(mootAsk(bound, { tasks, inputs: closed, decisions: [boundDecision] }), true);
  // A Task-scoped question follows its Task's object, not a different object its source named.
  const fromOther = askWith({ ask: { kind: "question", task_ref: "T-1" }, input_ref: "ev_other" });
  assert.equal(mootAsk(fromOther, {
    tasks, taskObjects,
    inputs: [
      { id: "ev_other", object: { kind: "mr", id: "mr!94" }, received_at: "2026-11-13T10:00:00Z" },
      { id: "ev_other_closed", object: { kind: "mr", id: "mr!94" }, state: "closed", received_at: "2026-11-13T11:00:00Z" },
    ],
  }), false);
});
test("moot question：对象 closed/merged 后不再 pending，评论不把已结束对象改回未结束", () => {
  const context = {
    object: { kind: "mr", id: "mr!93" },
    candidates: [{ task_ref: "T-1" }],
  };
  const asked = askWith({ ask: { kind: "question", context_ref: "collie:fact:context:ctx_1" } });
  const closed = { object: { kind: "mr", id: "mr!93" }, state: "closed", received_at: "2026-11-13T11:00:00Z" };
  const comment = { object: { kind: "mr", id: "mr!93" }, received_at: "2026-11-13T11:05:00Z" };
  assert.equal(mootAsk(asked, { context, inputs: [closed, comment] }), true);
  assert.equal(pendingAsk(asked, [asked], [], NOW, { context, inputs: [closed, comment] }), false);

  const reopened = { object: { kind: "mr", id: "mr!93" }, state: "opened", received_at: "2026-11-13T11:10:00Z" };
  assert.equal(mootAsk(asked, { context, inputs: [closed, comment, reopened] }), false);
  assert.equal(mootAsk(asked, { context, inputs: [{ object: { kind: "mr", id: "mr!93" }, merge_status: "merged", received_at: "2026-11-13T11:00:00Z" }] }), true);
  assert.equal(mootAsk(asked, { context, inputs: [{ object: { kind: "mr", id: "mr!99" }, state: "closed", received_at: "2026-11-13T11:00:00Z" }] }), false);

  const decision = { id: "dc_merge01", occurrence: { object_key: "mr:mr!93" } };
  const delivery = { decision_ref: "dc_merge01", outcome: "merged", delivered_at: "2026-11-13T11:20:00Z" };
  assert.equal(mootAsk(asked, { context, decisions: [decision], deliveries: [delivery] }), true);
  assert.equal(mootAsk(asked, { context, decisions: [{ ...decision, occurrence: { object_key: "mr:mr!99" } }], deliveries: [delivery] }), false);
});

test("moot question：moot 期间到达的迟到 Reply 只作历史，对象重开后请求重新 pending", () => {
  const context = { object: { kind: "mr", id: "mr!93" }, candidates: [{ task_ref: "T-1" }] };
  const asked = askWith({ ask: { kind: "question", context_ref: "collie:fact:context:ctx_1" } });
  const closed = { object: { kind: "mr", id: "mr!93" }, state: "closed", received_at: "2026-11-13T11:00:00Z" };
  const reopened = { object: { kind: "mr", id: "mr!93" }, state: "opened", received_at: "2026-11-13T11:10:00Z" };
  const tasks = [{ ref: "T-1", state: "ready" }];
  const late = replyWith(asked.id, { option: "continue:T-1", message: "", task_ref: "T-1" });
  late.received_at = "2026-11-13T11:05:00Z";
  // While the object is closed, the late Reply is history only and the ask stays moot.
  assert.equal(mootAsk(asked, { context, inputs: [closed, late], tasks }), true);
  assert.equal(pendingAsk(asked, [asked], [late], NOW, { context, inputs: [closed, late], tasks }), false);
  // Reopening the object makes the same ask pending again: the late Reply never settled it.
  assert.equal(mootAsk(asked, { context, inputs: [closed, late, reopened], tasks }), false);
  assert.equal(pendingAsk(asked, [asked], [late], NOW, { context, inputs: [closed, late, reopened], tasks }), true);
  // A Reply that arrived while the ask was still open settles it for good.
  const early = { ...late, received_at: "2026-11-13T10:30:00Z" };
  assert.equal(pendingAsk(asked, [asked], [early], NOW, { context, inputs: [closed, early, reopened], tasks }), false);
});

test("moot question：续接 Decision 的 task: 对象键不冒充 question 的对象", () => {
  // A task-scoped question whose source input names an MR; the Task's continuation Decision is
  // recorded on `task:T-1`, which names the Task itself, not the object the Task works on.
  const asked = askWith({ ask: { kind: "question", task_ref: "T-1" }, input_ref: "ev_source" });
  const continuation = {
    id: "dc_continue01", run: { kind: "build", task_ref: "T-1" },
    decided_at: "2026-11-13T10:05:00Z", occurrence: { object_key: "task:T-1", kind: "task" },
  };
  const inputs = [
    { id: "ev_source", object: { kind: "mr", id: "mr!93" }, received_at: "2026-11-13T10:00:00Z" },
    { id: "ev_closed", object: { kind: "mr", id: "mr!93" }, state: "closed", received_at: "2026-11-13T11:00:00Z" },
  ];
  assert.equal(mootAsk(asked, { tasks: [{ ref: "T-1", state: "ready" }], inputs, decisions: [continuation] }), true);
});

test("later 在 snooze 到期时重新 pending，边界时刻即到期", () => {
  const ask = askWith();
  const later = replyWith(ask.id, {
    option: "later",
    message: "",
    snooze_until: "2026-11-13T13:00:00Z",
  });
  assert.equal(pendingAsk(ask, [ask], [later], NOW), false);
  assert.equal(pendingAsk(ask, [ask], [later], "2026-11-13T13:00:00Z"), true);
  assert.equal(pendingAsk(ask, [ask], [later], "2026-11-13T13:00:01Z"), true);
});

test("多个 later 使用最新 snooze_until", () => {
  const ask = askWith();
  const replies = [
    replyWith(ask.id, { option: "later", message: "", snooze_until: "2026-11-13T12:30:00Z" }),
    replyWith(ask.id, { option: "later", message: "", snooze_until: "2026-11-13T14:00:00Z" }),
  ];
  assert.equal(pendingAsk(ask, [ask], replies, "2026-11-13T13:00:00Z"), false);
  assert.equal(pendingAsk(ask, [ask], replies, "2026-11-13T14:00:00Z"), true);
});

test("新的 ask 通过 supersedes_ref 取代旧的，双方事实不变", () => {
  const old = askWith();
  const replacement = askWith({ id: "dc_ask0000000002", supersedes_ref: old.id });
  assert.equal(pendingAsk(old, [old, replacement], [], NOW), false);
  assert.equal(pendingAsk(replacement, [old, replacement], [], NOW), true);
  assert.equal(old.supersedes_ref, null);
});

// ── Approval authorization ────────────────────────────────────

test("current pending Approval 的匹配 final accept 可以授权", () => {
  const approval = approvalWith();
  const accept = replyWith(approval.id, { option: "accept", message: "" });
  assert.equal(approvalError(approval, accept, decisionFixture, [approval], [], NOW), null);
});

test("重复 accept 被历史 final Reply 拒绝", () => {
  const approval = approvalWith();
  const first = replyWith(approval.id, { option: "accept", message: "", turn_id: "turn-first" });
  const duplicate = replyWith(approval.id, { option: "accept", message: "", turn_id: "turn-second" });
  assert.match(approvalError(approval, duplicate, decisionFixture, [approval], [first], NOW), /not currently pending/);
});

test("superseded 或 snoozed Approval 的迟到 accept 不得授权", () => {
  const approval = approvalWith();
  const accept = replyWith(approval.id, { option: "accept", message: "" });
  const replacement = askWith({ id: "dc_ask0000000002", supersedes_ref: approval.id, ask: { kind: "approval" } });
  assert.equal(approvalError(approval, accept, decisionFixture, [approval, replacement], [], NOW) !== null, true);

  const later = replyWith(approval.id, {
    option: "later",
    message: "",
    snooze_until: minutesAgo(-30),
    turn_id: "turn-later",
  });
  assert.equal(approvalError(approval, accept, decisionFixture, [approval], [later], NOW) !== null, true);
  assert.equal(approvalError(approval, accept, decisionFixture, [approval], [later], minutesAgo(-31)), null);
});

test("Approval 只接受结构化 accept，不认自由文本或其他 option", () => {
  const approval = approvalWith();
  for (const reply of [
    replyWith(approval.id, { option: null, message: "同意" }),
    replyWith(approval.id, { option: "drop", message: "" }),
    replyWith(approval.id, { option: "later", message: "同意", snooze_until: minutesAgo(1) }),
  ]) {
    assert.equal(approvalError(approval, reply, decisionFixture, [approval], [], NOW) !== null, true);
  }
  assert.match(
    approvalError(approval, replyWith("dc_other00000001", { option: "accept" }), decisionFixture, [approval], [], NOW),
    /request_id/,
  );
});

test("Approval action_ref 精确绑定 Decision id 与现有 action index", () => {
  const approval = approvalWith();
  const accept = replyWith(approval.id, { option: "accept", message: "" });
  for (const actionRef of [
    "dc_other0001:0",
    `${decisionFixture.id}:1`,
    `${decisionFixture.id}:00`,
    `${decisionFixture.id}:-1`,
    `${decisionFixture.id}:x`,
  ]) {
    const approval = approvalWith(decisionFixture, { action_ref: actionRef });
    assert.equal(approvalError(approval, accept, decisionFixture, [approval], [], NOW) !== null, true, actionRef);
  }

  const withSecond = clone(decisionFixture);
  withSecond.actions.push({ kind: "noop", risk_tags: [] });
  const second = approvalWith(withSecond, { action_ref: `${withSecond.id}:1` });
  assert.equal(approvalError(second, accept, withSecond, [second], [], NOW), null);
});

// ── Guard / priority ──────────────────────────────────────────

test("applyGuard 重算 risk、覆盖权威 hops，不产生生命周期字段", () => {
  const decision = clone(decisionFixture);
  decision.risk = { tags: ["delete_data"], requires_approval: true };
  const result = applyGuard(decision, ruleset, { authoritative: { hops: 6 } });
  assert.deepEqual(result.hits, []);
  assert.equal(result.requires_approval, false);
  assert.equal(result.approval, null);
  assert.deepEqual(result.decision.risk, { tags: [], requires_approval: false });
  assert.equal(result.decision.occurrence.hops, 6);
  assert.equal(decision.occurrence.hops, 0);
  assert.equal("state" in result.decision, false);
  assert.equal("card" in result.decision, false);
});

test("风险动作生成独立 Approval 并绑定精确 action", () => {
  const decision = clone(decisionFixture);
  decision.actions = [
    { kind: "noop", risk_tags: [] },
    {
      kind: "emit_command",
      risk_tags: [],
      egress: { target: "gitlab", op: "comment", payload_ref: "/tmp/comment.md" },
    },
  ];
  const result = applyGuard(decision, ruleset);
  assert.deepEqual(result.hits, ["outbound_message"]);
  assert.equal(result.requires_approval, true);
  assert.deepEqual(result.decision.risk, { tags: ["outbound_message"], requires_approval: true });
  assert.deepEqual(result.approval, {
    kind: "approval",
    prompt: "动作命中护栏（outbound_message），需要授权",
    action_ref: `${decision.id}:1`,
  });
  assert.equal("request" in result.decision, false);
});

test("多个 guarded actions 必须拆成多个 Decisions", () => {
  const decision = clone(decisionFixture);
  decision.actions = [
    { kind: "emit_command", risk_tags: ["delete_data"], egress: { target: "gitlab", op: "merge", payload_ref: "/tmp/a" } },
    { kind: "emit_command", risk_tags: [], egress: { target: "im", op: "notify", payload_ref: "/tmp/b" } },
  ];
  assert.throws(() => applyGuard(decision, ruleset), /多个 guarded actions/);
});

test("guard 可用 approval.action_index 强制 priority 授权，即使 risk tags 为空", () => {
  const decision = clone(decisionFixture);
  decision.actions = [{ kind: "priority", risk_tags: [], priority: { target_task: "COLL-42", value: 1 } }];
  const result = applyGuard(decision, ruleset, {
    approval: { action_index: 0, prompt: "24h 内第三次调序，请确认" },
  });
  assert.deepEqual(result.hits, []);
  assert.deepEqual(result.decision.risk, { tags: [], requires_approval: true });
  assert.deepEqual(result.approval, {
    kind: "approval",
    prompt: "24h 内第三次调序，请确认",
    action_ref: `${decision.id}:0`,
  });
});

test("显式 priority 授权不能绑定另一个风险动作", () => {
  const decision = clone(decisionFixture);
  decision.actions = [
    { kind: "priority", risk_tags: [], priority: { target_task: "COLL-42", value: 1 } },
    { kind: "emit_command", risk_tags: [], egress: { target: "im", op: "notify", payload_ref: "/tmp/b" } },
  ];
  assert.throws(() => applyGuard(decision, ruleset, {
    approval: { action_index: 0, prompt: "调序授权" },
  }), /多个 guarded actions/);
});

test("一条 Decision 最多一个 spawn_task", () => {
  const decision = clone(decisionFixture);
  decision.actions.push(clone(decision.actions[0]));
  assert.throws(() => applyGuard(decision, ruleset), /最多一个 spawn_task/);
});

test("规则集不可删改七条护栏", () => {
  assert.equal(assertRulesetGuard(ruleset), true);
  assert.throws(() => assertRulesetGuard({ ...ruleset, ask_first: ruleset.ask_first.slice(1) }), /ask_first/);
});

const priorityDecision = (objectKey, decidedAt) => ({
  occurrence: { object_key: objectKey },
  decided_at: decidedAt,
  actions: [{ kind: "priority", risk_tags: [], priority: { target_task: "COLL-42", value: 1 } }],
});

test("priority 第 3 次需要独立 Approval，窗口按 object 计算", () => {
  const history = [priorityDecision("mr:1", hoursAgo(2)), priorityDecision("mr:1", hoursAgo(1))];
  const candidate = priorityDecision("mr:1", NOW);
  const result = checkPriorityChange(history, candidate, NOW);
  assert.equal(result.requires_approval, true);
  assert.equal(result.allowed, false);
  assert.equal("requires_card" in result, false);
  assert.equal(priorityChanges([...history, priorityDecision("mr:2", NOW)], "mr:1", NOW).length, 2);
  assert.equal(checkPriorityChange(history.slice(1), candidate, NOW).requires_approval, false);
  assert.equal(checkPriorityChange([priorityDecision("mr:1", hoursAgo(25))], candidate, NOW).requires_approval, false);
});

// ── Preserved non-lifecycle invariants ────────────────────────

test("hops 第 8 跳可派发，第 9 跳只记录并要求 Request", () => {
  assert.equal(checkHops({ hops: 8 }).dispatch, true);
  const verdict = checkHops({ hops: 9 });
  assert.equal(verdict.dispatch, false);
  assert.equal(verdict.record_only, true);
  assert.equal(verdict.request_required, true);
  assert.equal("card_required" in verdict, false);
  assert.equal(nextHops(decisionFixture).decision.occurrence.hops, 1);
  assert.throws(() => checkHops({ hops: -1 }), /非负整数/);
});

test("预算全局每小时 100 次，人类消息不计费", () => {
  const cases = Array.from({ length: 100 }, (_, index) => ({
    origin: "event",
    input_ref: `ev_${index}`,
    created_at: minutesAgo(index % 30),
    space: `space-${index % 3}`,
  }));
  assert.equal(checkBudget(cases, NOW).allowed, false);
  assert.equal(checkBudget([...cases, { origin: "human", input_ref: "msg_1", created_at: NOW }], NOW).used, 100);
  assert.equal(checkBudget(cases.slice(1), NOW).allowed, true);
  assert.equal(checkBudget([{ origin: "event", input_ref: "ev_old", created_at: minutesAgo(61) }], NOW).used, 0);
});

test("长任务 idle 或 stalled 都不是 failure", async () => {
  const receipt = await fixture("receipt");
  receipt.progress = { ...receipt.progress, advanced: false, verdict: "idle_normal" };
  receipt.task.state_changed_at = minutesAgo(30);
  assert.deepEqual(judgeProgress(receipt, NOW), {
    basis: "task_state_advance",
    verdict: "idle_normal",
    advanced: false,
    idle_minutes: 30,
    idle_ok_minutes: 90,
    is_failure: false,
  });
  receipt.task.state_changed_at = minutesAgo(120);
  assert.equal(judgeProgress(receipt, NOW).verdict, "stalled");
  assert.equal(judgeProgress(receipt, NOW).is_failure, false);
});

test("输入不携带执行参数，正文只使用本地绝对路径", async () => {
  const event = await fixture("input");
  assert.equal(checkInputAcceptable(event).ok, true);
  assert.equal(checkInputAcceptable({ ...event, cwd: "/tmp" }).ok, false);
  assert.equal(checkInputAcceptable({ ...event, data_ref: "https://example.com" }).ok, false);
  assert.equal(checkInputAcceptable({ ...event, title: "{id}" }).ok, false);
});
