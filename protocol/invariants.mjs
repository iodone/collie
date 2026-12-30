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

/**
 * 人的答复是否为最终答复；later 永远不是最终答复。
 * 只有结构化 option 才结算 Request：自由文本、--comment 或不带 option 的回复只是人消息。
 */
export function isFinalReply(message) {
  if (!message || message.source !== "human" || !message.reply) return false;
  const { option } = message.reply;
  if (option === "later") return false;
  return typeof option === "string" && option.trim().length > 0;
}

/** 一个候选 Task 在 render 时派生出的结构化 option id；payload 不保存它。 */
export function questionOptionId(taskRef) {
  return `continue:${String(taskRef ?? "")}`;
}

/**
 * 从不可变 question context payload 在 render/校验时派生 choices。
 * payload 只带候选与续接效果；这里不读取、也不写回任何持久 options。
 */
export function questionChoices(context, taskRef = null, states = null) {
  // states is what each candidate's Task is now (the projection's candidate_states); the payload's
  // own state is when the question was asked. A candidate whose Task already ended is not offered.
  const stateOf = (ref, fallback) => {
    const current = states && typeof states === "object" ? states[ref] : null;
    return current ?? fallback ?? null;
  };
  const candidates = Array.isArray(context?.candidates) ? context.candidates : [];
  const valid = candidates.filter((candidate) => candidate && typeof candidate.task_ref === "string" && candidate.task_ref);
  const choices = valid.flatMap((candidate) => {
    const state = stateOf(candidate.task_ref, candidate.state);
    if (state === "done") return [];
    const effect = candidate.effect ?? null;
    const summary = effect?.summary ?? effect?.description
      ?? `继续 ${candidate.task_ref}${state ? `（${state}）` : ""}`;
    return [{
      option: questionOptionId(candidate.task_ref),
      task_ref: candidate.task_ref,
      state,
      effect,
      label: summary,
      description: effect?.summary ?? effect?.description ?? null,
    }];
  });
  if (choices.length) return choices;
  if (valid.length) return [];
  if (typeof taskRef === "string" && taskRef) {
    if (stateOf(taskRef, null) === "done") return [];
    return [{
      option: questionOptionId(taskRef),
      task_ref: taskRef,
      state: null,
      effect: null,
      label: `继续 ${taskRef}`,
      description: `续接 Task ${taskRef}`,
    }];
  }
  // A question with neither candidates nor a Task is independent: answering it settles the ask
  // and nothing else, so it derives one plain answer option.
  return [{
    option: "answer",
    task_ref: null,
    state: null,
    effect: null,
    label: "回答",
    description: "回答这个问题",
  }];
}

/** 一个事实是否说明对象已经 closed / merged。 */
function endedInput(input) {
  const state = typeof input?.state === "string" ? input.state.toLowerCase() : null;
  const merge = typeof input?.merge_status === "string" ? input.merge_status.toLowerCase() : null;
  return ["closed", "merged"].includes(state ?? "") || ["closed", "merged"].includes(merge ?? "");
}

function sameObject(a, b) {
  return Boolean(a && b && a.kind === b.kind && a.id === b.id);
}

/** 同对象 input / Delivery 是否把对象带到 closed / merged；返回结束时间（没有时间来源时为空串），
 *  未结束返回 null。给定 before 时只看那一刻及之前的事实。 */
function objectEndedAt(object, options, before = null) {
  if (!object || typeof object.kind !== "string" || typeof object.id !== "string") return null;
  const events = [];
  for (const input of Array.isArray(options.inputs) ? options.inputs : []) {
    if (!sameObject(input?.object, object)) continue;
    // What the source said about the object's state; a message that says nothing about it
    // (for example a comment on the same object) must not un-end a closed or merged object.
    if (typeof input?.state !== "string" && typeof input?.merge_status !== "string") continue;
    events.push({ at: String(input.received_at ?? input.at ?? ""), ended: endedInput(input) });
  }
  const decisions = Array.isArray(options.decisions) ? options.decisions : [];
  const objectKey = `${object.kind}:${object.id}`;
  for (const delivery of Array.isArray(options.deliveries) ? options.deliveries : []) {
    const outcome = String(delivery?.outcome ?? "").toLowerCase();
    if (!["merged", "closed"].includes(outcome)) continue;
    const source = decisions.find((item) => item?.id === delivery?.decision_ref);
    if (source?.occurrence?.object_key !== objectKey) continue;
    events.push({ at: String(delivery?.delivered_at ?? ""), ended: true });
  }
  const known = before === null ? events : events.filter((event) => !event.at || event.at <= before);
  if (!known.length) return null;
  known.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return known.at(-1).ended ? known.at(-1).at : null;
}

/** 一条 question ask 指向哪些对象：context 的对象；绑定 Task 覆盖的对象；两者都没有时是提问来源的对象。 */
function objectsOfAsk(decision, ask, context, options) {
  const objects = [];
  const add = (object) => {
    if (!object || typeof object.kind !== "string" || typeof object.id !== "string") return;
    if (object.kind === "none" || !object.id) return;
    if (!objects.some((item) => sameObject(item, object))) objects.push({ kind: object.kind, id: object.id });
  };
  add(context?.object);
  if (objects.length) return objects;
  if (typeof ask.task_ref === "string" && ask.task_ref) {
    add(options.taskObjects?.[ask.task_ref]);
    const bound = (Array.isArray(options.decisions) ? options.decisions : [])
      .filter((item) => item?.run?.task_ref === ask.task_ref)
      .map((item) => {
        const key = typeof item?.occurrence?.object_key === "string" ? item.occurrence.object_key : "";
        const index = key.indexOf(":");
        return index > 0
          ? { at: String(item.decided_at ?? ""), kind: key.slice(0, index), id: key.slice(index + 1) }
          : null;
      })
      // A continuation Decision answers a Reply whose object is the Task itself (`task:<ref>`):
      // that key names the Task, not the object the Task works on.
      .filter((item) => item && item.id && item.kind !== "task" && item.kind !== "none")
      .sort((a, b) => a.at.localeCompare(b.at))
      .at(-1);
    if (bound) add({ kind: bound.kind, id: bound.id });
    if (objects.length) return objects;
  }
  const inputs = Array.isArray(options.inputs) ? options.inputs : [];
  add(inputs.find((input) => input && input.id === decision?.input_ref)?.object);
  if (objects.length) return objects;
  // A system question raised without an input still names the object it occurred on.
  const key = typeof decision?.occurrence?.object_key === "string" ? decision.occurrence.object_key : "";
  const index = key.indexOf(":");
  if (index > 0) add({ kind: key.slice(0, index), id: key.slice(index + 1) });
  return objects;
}

/**
 * 一个 question ask 是否已经 moot：绑定的 Task 已 done，或它指向的对象 closed / merged。
 * 投影只读事实；moot 不写回 Decision，只让 Request 不再 pending。
 * 给定 before 时只认那一刻及之前已经成立的 moot：此后的回复是迟到历史，不把 moot 变回已结算。
 */
export function mootAsk(decision, options = {}) {
  const ask = askOf(decision);
  if (!ask || ask.kind !== "question") return false;
  const tasks = Array.isArray(options.tasks) ? options.tasks : [];
  const replies = Array.isArray(options.replies) ? options.replies : [];
  const before = typeof options.before === "string" && options.before ? options.before : null;
  // The final replies at `before` may themselves have finalized the Task (a Task-closing answer on
  // the ask). Same-millisecond timestamps must not turn that settlement into a moot, and a comment
  // recorded in the same millisecond must not hide the closing reply.
  const finalReplies = before
    ? replies.filter((message) => message?.source === "human" && message.reply?.request_id === decision.id
      && String(message.received_at ?? "") === before && isFinalReply(message))
    : [];
  const closesTask = (ref) => finalReplies.some((message) => message.reply?.task_ref === ref
    && (message.reply.option === "archive" || message.reply.option === "drop"
      || (message.reply.option === "accept" && typeof message.reply.receipt_ref === "string" && message.reply.receipt_ref)));
  const doneBefore = (at, ref) => {
    if (!before) return true;
    if (!at) return !closesTask(ref);
    if (at < before) return true;
    return at === before && !closesTask(ref);
  };
  // Whether a Task was already done before `before`: a Task finished by this very reply shares or
  // follows its timestamp, and a reply that answers an ask only finalized the Task when that ask
  // was still pending; a late answer is history and never closes the Task.
  const taskDone = (ref) => {
    if (typeof ref !== "string" || !ref) return false;
    const known = tasks.filter((item) => item?.ref === ref);
    if (known.length) {
      // The Task list is the truth when it knows the Task: a closing reply whose command failed
      // leaves the Task active, and a late reply never closes it.
      for (const item of known) {
        if (item.state !== "done") continue;
        const at = typeof item.done_at === "number"
          ? new Date(item.done_at).toISOString()
          : typeof item.done_at === "string" ? item.done_at : "";
        if (doneBefore(at, ref)) return true;
      }
      return false;
    }
    for (const message of replies) {
      const reply = message?.reply;
      if (!reply || message.source !== "human" || reply.task_ref !== ref) continue;
      if (reply.request_id) continue;
      const closed = reply.option === "archive" || reply.option === "drop"
        || (reply.option === "accept" && typeof reply.receipt_ref === "string" && reply.receipt_ref !== "");
      if (!closed) continue;
      const at = String(message.received_at ?? "");
      if (doneBefore(at, ref)) return true;
    }
    return false;
  };
  if (typeof ask.task_ref === "string" && ask.task_ref && taskDone(ask.task_ref)) return true;
  const context = options.context ?? null;
  if (context) {
    const candidates = Array.isArray(context.candidates) ? context.candidates : [];
    if (candidates.length && candidates.every((candidate) => taskDone(candidate?.task_ref))) return true;
  }
  for (const object of objectsOfAsk(decision, ask, context, options)) {
    if (objectEndedAt(object, options, before) !== null) return true;
  }
  return false;
}

/** 一个 Decision 问人的那个动作；没有问就不是 ask。 */
export function askOf(decision) {
  const action = (decision?.actions ?? []).find((item) => item && item.kind === "ask");
  return action?.ask ?? null;
}

/**
 * 一个 ask 当前是否仍待答复：未被替代、没有匹配的最终 Reply，且最新 snooze 已到期。
 */
export function pendingAsk(decision, asks, replies, now, options = {}) {
  if (!decision || typeof decision.id !== "string" || !askOf(decision)) return false;
  const superseded = (asks || []).some((candidate) => candidate
    && candidate.id !== decision.id
    && candidate.space === decision.space
    && candidate.supersedes_ref === decision.id);
  if (superseded) return false;
  if (mootAsk(decision, { ...options, replies: replies || [] })) return false;

  const matching = (replies || []).filter((message) => message
    && message.source === "human"
    && message.reply
    && message.reply.request_id === decision.id);
  // A final reply that arrived while the ask was already moot is history only: it never settles
  // the ask, so reopening the object or the Task makes the same ask pending again.
  const settled = matching.some((message) => {
    if (!isFinalReply(message)) return false;
    const at = typeof message.received_at === "string" && message.received_at ? message.received_at : null;
    return !at || !mootAsk(decision, { ...options, replies: replies || [], before: at });
  });
  if (settled) return false;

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
