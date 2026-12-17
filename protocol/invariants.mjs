// 纯协议不变量：不写库、不联网、不读时钟；当前时间由调用方传入。
import {
  ASK_FIRST,
  BUDGET_PER_HOUR,
  BUDGET_WINDOW_MINUTES,
  MAX_HOPS,
  PRIORITY_MAX_CHANGES_PER_24H,
  PRIORITY_WINDOW_HOURS,
} from "./constants.mjs";

const HOUR_MS = 60 * 60 * 1000;

function ms(iso) {
  const value = Date.parse(iso);
  if (Number.isNaN(value)) throw new Error(`时间格式非法: ${iso}`);
  return value;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function isAskFirstTag(tag) {
  return ASK_FIRST.includes(tag);
}

// ── Request / Reply ──────────────────────────────────────────

/** 人的答复是否为最终答复；later 永远不是最终答复。 */
export function isFinalReply(message) {
  if (!message || message.source !== "human" || !message.reply) return false;
  const { option, message: text } = message.reply;
  if (option === "later") return false;
  return (option !== null && option !== undefined)
    || (typeof text === "string" && text.trim().length > 0);
}

/** 一个 Decision 问人的那个动作；没有问就不是 ask。 */
export function askOf(decision) {
  const action = (decision?.actions ?? []).find((item) => item && item.kind === "ask");
  return action?.ask ?? null;
}

/**
 * 一个 ask 当前是否仍待答复：未被替代、没有匹配的最终 Reply，且最新 snooze 已到期。
 */
export function pendingAsk(decision, asks, replies, now) {
  if (!decision || typeof decision.id !== "string" || !askOf(decision)) return false;
  const superseded = (asks || []).some((candidate) => candidate
    && candidate.id !== decision.id
    && candidate.space === decision.space
    && candidate.supersedes_ref === decision.id);
  if (superseded) return false;

  const matching = (replies || []).filter((message) => message
    && message.source === "human"
    && message.reply
    && message.reply.request_id === decision.id);
  if (matching.some(isFinalReply)) return false;

  const snoozes = matching
    .filter((message) => message.reply.option === "later" && message.reply.snooze_until)
    .map((message) => ms(message.reply.snooze_until));
  return snoozes.length === 0 || Math.max(...snoozes) <= ms(now);
}

/**
 * 校验 Approval 授权。priorReplies 不包含候选 Reply，因此历史 accept 会拒绝重复执行。
 * 返回 null 表示可执行，否则返回 concise reason。
 */
export function approvalError(askDecision, reply, decision, asks, priorReplies, now) {
  const ask = askOf(askDecision);
  if (!ask || ask.kind !== "approval") return "ask is not an approval";
  if (!reply || reply.source !== "human" || !reply.reply) return "reply is not a person's answer";
  if (reply.reply.request_id !== askDecision.id) return "reply request_id does not match";
  if (!pendingAsk(askDecision, asks, priorReplies, now)) return "ask is not currently pending";
  if (!isFinalReply(reply) || reply.reply.option !== "accept") return "reply is not a final accept";
  if (typeof ask.action_ref !== "string") return "approval has no action_ref";
  if (!decision || typeof decision.id !== "string" || !Array.isArray(decision.actions)) {
    return "decision has no actions";
  }

  const match = /^(dc_[0-9a-z]{8,32}):(0|[1-9][0-9]*)$/.exec(ask.action_ref);
  if (!match || match[1] !== decision.id) return "action_ref does not match decision";
  const actionIndex = Number(match[2]);
  if (!Number.isSafeInteger(actionIndex) || actionIndex >= decision.actions.length
    || !decision.actions[actionIndex] || typeof decision.actions[actionIndex] !== "object") {
    return "action_ref does not identify an existing action";
  }
  if (ask.action_ref !== `${decision.id}:${actionIndex}`) return "action_ref is not canonical";
  return null;
}

// ── hops / budget / priority ─────────────────────────────────

export function checkHops(event, { max_hops = MAX_HOPS } = {}) {
  assert(event != null && typeof event === "object", "checkHops 需要事件对象");
  const hops = event.hops;
  assert(Number.isInteger(hops) && hops >= 0, `hops 必须是非负整数，实际 ${String(hops)}`);
  const dispatch = hops <= max_hops;
  return {
    hops,
    max_hops,
    dispatch,
    record_only: !dispatch,
    request_required: !dispatch,
    reason: dispatch ? "ok" : `hops ${hops} > ${max_hops}，只记录并写 Request`,
  };
}

export function nextHops(decision, { max_hops = MAX_HOPS } = {}) {
  assert(decision && decision.occurrence, "nextHops 需要带 occurrence 的 Decision");
  const hops = decision.occurrence.hops + 1;
  const dispatch = hops <= max_hops;
  return {
    hops,
    max_hops,
    dispatch,
    record_only: !dispatch,
    request_required: !dispatch,
    decision: { ...decision, occurrence: { ...decision.occurrence, hops } },
    reason: dispatch ? "ok" : `派生到第 ${hops} 跳已超过 ${max_hops}，只记录并写 Request`,
  };
}

export function usedBudget(judgments, now, { window_minutes = BUDGET_WINDOW_MINUTES } = {}) {
  const end = ms(now);
  const start = end - window_minutes * 60 * 1000;
  const seen = new Set();
  return (judgments || []).filter((item) => {
    if (!item || item.origin !== "event") return false;
    const time = ms(item.decided_at ?? item.created_at);
    if (!(time > start && time <= end)) return false;
    // One wake-up per input: a Decision and the Request it raised are one judgment.
    const key = item.input_ref ?? item.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function checkBudget(judgments, now, { limit = BUDGET_PER_HOUR, window_minutes = BUDGET_WINDOW_MINUTES } = {}) {
  const end = ms(now);
  const inWindow = usedBudget(judgments, now, { window_minutes });
  const used = inWindow.length;
  const remaining = Math.max(0, limit - used);
  const allowed = used < limit;
  const oldest = inWindow.length ? Math.min(...inWindow.map((item) => ms(item.decided_at ?? item.created_at))) : end;
  return {
    scope: "global",
    limit,
    used,
    remaining,
    allowed,
    degrade_to_todo: !allowed,
    window_minutes,
    window_start: new Date(end - window_minutes * 60 * 1000).toISOString(),
    window_end: new Date(end).toISOString(),
    reset_at: new Date(oldest + window_minutes * 60 * 1000).toISOString(),
  };
}

export function priorityChanges(decisions, objectKey, now, { window_hours = PRIORITY_WINDOW_HOURS } = {}) {
  const end = ms(now);
  const start = end - window_hours * HOUR_MS;
  return (decisions || []).filter((decision) => {
    if (!decision || !decision.occurrence || decision.occurrence.object_key !== objectKey) return false;
    const time = ms(decision.decided_at);
    return time > start && time <= end
      && (decision.actions || []).some((action) => action && action.kind === "priority");
  });
}

export function checkPriorityChange(
  decisions,
  candidate,
  now,
  { max_changes = PRIORITY_MAX_CHANGES_PER_24H, window_hours = PRIORITY_WINDOW_HOURS } = {},
) {
  assert(candidate && candidate.occurrence, "checkPriorityChange 需要带 occurrence 的候选决定");
  const objectKey = candidate.occurrence.object_key;
  const changesInWindow = priorityChanges(decisions, objectKey, now, { window_hours }).length;
  const requiresApproval = changesInWindow >= max_changes;
  return {
    object_key: objectKey,
    changes_in_window: changesInWindow,
    max_changes,
    window_hours,
    next_change_index: changesInWindow + 1,
    requires_approval: requiresApproval,
    allowed: !requiresApproval,
    reason: requiresApproval
      ? `该对象 ${window_hours}h 内已改 ${changesInWindow} 次 priority，第 ${changesInWindow + 1} 次需要 Approval`
      : "ok",
  };
}

// ── Guard ────────────────────────────────────────────────────

function actionGuardHits(action) {
  const hits = new Set();
  if (!action) return [];
  for (const tag of action.risk_tags || []) hits.add(tag);
  if (action.kind === "emit_command" && action.egress
    && (action.egress.op === "comment" || action.egress.op === "notify")) {
    hits.add("outbound_message");
  }
  if (action.kind === "spawn_task" && action.spawn && action.spawn.access === "full") {
    hits.add("change_permission");
  }
  return [...hits];
}

/** 只从动作推导风险，不信任 decision.risk.tags。 */
export function guardHits(decision) {
  const hits = new Set();
  for (const action of (decision && decision.actions) || []) {
    for (const tag of actionGuardHits(action)) hits.add(tag);
  }
  for (const tag of hits) {
    if (!isAskFirstTag(tag)) return [...hits, tag];
  }
  return [...hits];
}

export function assertRulesetGuard(ruleset) {
  assert(ruleset && Array.isArray(ruleset.ask_first), "规则集缺 ask_first");
  const got = ruleset.ask_first;
  assert(got.length === ASK_FIRST.length, `ask_first 必须恰好 ${ASK_FIRST.length} 条`);
  const gotSet = new Set(got);
  assert(gotSet.size === got.length, "ask_first 有重复项");
  for (const tag of ASK_FIRST) assert(gotSet.has(tag), `ask_first 缺 ${tag}`);
  for (const tag of gotSet) assert(ASK_FIRST.includes(tag), `ask_first 出现未知项 ${tag}`);
  return true;
}

/**
 * 重算风险并为唯一 guarded action 生成独立 Approval 描述。
 * approval.action_index 可强制 priority 等低风险动作进入授权；不同动作不得共用一个 Approval。
 */
export function applyGuard(decision, ruleset, { authoritative = {}, approval = null } = {}) {
  assertRulesetGuard(ruleset);
  assert(decision && typeof decision === "object", "applyGuard 需要 Decision");
  assert((decision.actions || []).filter((action) => action && action.kind === "spawn_task").length <= 1,
    "一条 Decision 最多一个 spawn_task；多个 Task 需要多个 Decision");

  const perAction = (decision.actions || []).map(actionGuardHits);
  const hits = guardHits(decision);
  const guardedIndexes = new Set();
  perAction.forEach((actionHits, index) => {
    if (actionHits.length > 0) guardedIndexes.add(index);
  });

  if (approval !== null && approval !== undefined) {
    assert(Number.isInteger(approval.action_index) && approval.action_index >= 0
      && approval.action_index < (decision.actions || []).length,
    "approval.action_index 必须指向现有 action");
    assert(typeof approval.prompt === "string" && approval.prompt.trim().length > 0,
      "approval.prompt 必须非空");
    guardedIndexes.add(approval.action_index);
  }
  assert(guardedIndexes.size <= 1, "多个 guarded actions 需要分别写入 Decisions");

  const requiresApproval = guardedIndexes.size === 1;
  const occurrence = { ...(decision.occurrence || {}) };
  if (authoritative.hops !== undefined) occurrence.hops = authoritative.hops;
  const next = {
    ...decision,
    occurrence,
    risk: { tags: hits, requires_approval: requiresApproval },
  };

  let independentApproval = null;
  if (requiresApproval) {
    const actionIndex = [...guardedIndexes][0];
    const prompt = approval && approval.action_index === actionIndex
      ? approval.prompt
      : `动作命中护栏（${hits.join(" / ") || "priority"}），需要授权`;
    independentApproval = {
      kind: "approval",
      prompt,
      action_ref: `${decision.id}:${actionIndex}`,
    };
  }

  return {
    decision: next,
    hits,
    requires_approval: requiresApproval,
    approval: independentApproval,
  };
}

// ── Progress / Event input ───────────────────────────────────

export function judgeProgress(receipt, now, { idle_ok_minutes = 90 } = {}) {
  assert(receipt && receipt.task, "judgeProgress 需要 Receipt");
  const idleMinutes = (ms(now) - ms(receipt.task.state_changed_at)) / 60000;
  const advanced = Boolean(receipt.progress && receipt.progress.advanced);
  const verdict = advanced ? "advanced" : idleMinutes < idle_ok_minutes ? "idle_normal" : "stalled";
  return {
    basis: "task_state_advance",
    verdict,
    advanced,
    idle_minutes: Math.round(idleMinutes * 10) / 10,
    idle_ok_minutes,
    is_failure: false,
  };
}

// What an input may not carry: execution parameters. Its body is `content`, which is data the
// brief only ever references.
const FORBIDDEN_INPUT_KEYS = ["cwd", "agent", "access", "tells", "prompt", "body", "text"];

export function checkInputAcceptable(input) {
  const reasons = [];
  if (!input || typeof input !== "object") return { ok: false, reasons: ["输入不是对象"] };
  for (const key of FORBIDDEN_INPUT_KEYS) {
    if (key in input) reasons.push(`输入不得自带执行参数 ${key}`);
  }
  if (typeof input.data_ref !== "string" || !/^(\/[^\s]+|collie:fact:[a-z]+:[^\s]+)$/.test(input.data_ref)) {
    reasons.push("data_ref 必须指向本输入（collie:fact:…）或一个绝对文件路径：外部正文不内联、不走 http");
  }
  if (typeof input.title === "string") {
    if (/[{}]/.test(input.title)) reasons.push("title 不得含 {}");
    if (/^[\s-]/.test(input.title)) reasons.push("title 不得以空白或 - 开头");
  }
  let hopsVerdict = null;
  try {
    hopsVerdict = checkHops(input);
  } catch (error) {
    reasons.push(error.message);
  }
  return {
    ok: reasons.length === 0,
    reasons,
    hops: hopsVerdict,
    dispatch: hopsVerdict ? hopsVerdict.dispatch : false,
    record_only: hopsVerdict ? hopsVerdict.record_only : true,
  };
}
