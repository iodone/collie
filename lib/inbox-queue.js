import { LABELS } from "../core/labels.js";
// Pure, read-only Work projections for the chat mod's Inbox shell. No service imports or persisted view state.
export { projectWork } from "../core/inbox-projection.js";
const time = (value) => Date.parse(value ?? "") || 0;
const numericTime = (value) => typeof value === "number" ? value : time(value);

export const STAGE_WORD = {
  needs: "Needs you", todo: "Todo", working: "Working", settled: "Settled",
};

export function taskTitle(work, target = null) {
  return String(target?.title ?? work?.title ?? work?.task?.title ?? work?.request?.prompt ?? itemRef(work, target));
}

export function itemRef(work, target = null) {
  const ref = target?.ref ?? work?.task_ref ?? work?.task?.ref;
  return ref ? String(ref).toUpperCase() : String(work?.id ?? work?.request_id ?? "");
}

export function originLabel(work) {
  const origin = work?.origin_info;
  if (!origin) return null;
  if (origin.kind === "human" || origin.source === "chat") return "Chat";
  if (origin.source === "gitlab") return "GitLab";
  return origin.source ? String(origin.source) : "Event";
}

export function filterBySpace(items, filter = "current", currentSpace = null) {
  if (filter === "all") return [...(Array.isArray(items) ? items : [])];
  const space = filter === "current" ? currentSpace : filter;
  return (Array.isArray(items) ? items : []).filter((item) => item?.space === space);
}

export function todoReason(work) {
  const target = work?.task;
  if (target?.reason) return target.reason;
  const dependsOn = Array.isArray(target?.depends_on) ? target.depends_on : [];
  if (dependsOn.length) return `after ${dependsOn.join(", ")}`;
  if (target?.state === "todo") return "not started";
  return work?.why ?? null;
}

export function taskLifecycle(task) {
  const state = String(task?.state ?? "");
  return state === "running" || state === "ready" || state === "done" ? state : "todo";
}

// Only working/blocked agents are active. An open but idle terminal is history, not Working.
const currentTerminal = (target, terminal) => typeof target?.created_at !== "number"
  || typeof terminal.created_ms !== "number" || terminal.created_ms >= target.created_at;

export function liveRoles(target, terminals = []) {
  const key = target?.key;
  const label = key ? `${key.slug}#${key.id}` : null;
  const record = Array.isArray(target?.live) ? target.live : [];
  const terms = label ? terminals.filter((k) => k.state === "live" && k.labels?.[LABELS.task] === label && currentTerminal(target, k)) : [];
  const active = (status) => status === "working" || status === "blocked";
  const has = (role) => record.some((a) => a.role === role && active(a.status))
    || terms.some((k) => k.labels?.[LABELS.role] === role && active(k.status));
  const helper = (role) => Boolean(role) && role !== "driver" && role !== "worker";
  const driver = record.some((a) => !helper(a.role) && active(a.status))
    || terms.some((k) => !helper(k.labels?.[LABELS.role]) && active(k.status));
  const blocked = record.some((a) => a.status === "blocked") || terms.some((k) => k.status === "blocked");
  const other = record.some((a) => helper(a.role) && !["reviewer", "verifier"].includes(a.role) && active(a.status))
    || terms.some((k) => helper(k.labels?.[LABELS.role]) && !["reviewer", "verifier"].includes(k.labels?.[LABELS.role]) && active(k.status));
  return { driver, reviewer: has("reviewer"), verifier: has("verifier"), other, blocked };
}

// Pending Request and done Task deliberately precede live agents and every other Task state.
export function itemStage(work, live = {}) {
  if (work?.requests?.length || work?.request) return "needs";
  const lifecycle = taskLifecycle(work?.task);
  if (lifecycle === "done") return "settled";
  if (live.blocked) return "needs";
  if (live.driver || live.reviewer || live.verifier || live.other) return "working";
  if (lifecycle === "ready") return "needs";
  const task = work?.task;
  if (lifecycle === "running" && (task?.status === "needs" || task?.needs === "stopped")) return "needs";
  if (lifecycle === "running") return "working";
  return "todo";
}

const ATTENTION_WORD = { ready: "Ready", blocked: "Blocked", decision: "Decision", interrupted: "Interrupted" };

export function attentionReason(work, live = {}) {
  if (itemStage(work, live) !== "needs") return null;
  if (work?.requests?.length || work?.request) return "decision";
  if (live.blocked) return "blocked";
  if (taskLifecycle(work?.task) === "ready") return "ready";
  const task = work?.task;
  if (task?.state === "running" && (task.status === "needs" || task.needs === "stopped")) return "interrupted";
  return "decision";
}

const SETTLED_WORD = { accept: "Accepted", archive: "Closed", drop: "Dropped" };

export function workLabel(work, live = {}) {
  const stage = itemStage(work, live);
  const reason = attentionReason(work, live);
  const reply = work?.replies?.at(-1);
  const outcome = reply?.reply?.option ?? reply?.option;
  if (stage === "settled" && SETTLED_WORD[outcome]) return `${STAGE_WORD[stage]} · ${SETTLED_WORD[outcome]}`;
  return reason ? `${STAGE_WORD[stage]} · ${ATTENTION_WORD[reason]}` : STAGE_WORD[stage] ?? stage;
}

export const itemNeed = (work) => taskLifecycle(work?.task) === "ready" && work?.receipt ? "ready" : "needs";

const canAccept = (work) => work?.request?.kind === "approval" || itemNeed(work) === "ready";

export function availableActions(work, live = {}) {
  const stage = itemStage(work, live);
  const actions = [];
  if (stage === "needs" && canAccept(work)) actions.push("accept");
  actions.push("reply");
  if (stage !== "settled") actions.push("archive");
  return actions;
}

export function replyAction(work, live = {}) {
  switch (attentionReason(work, live)) {
    case "ready": return "继续修改或再次执行（ready → running）";
    case "blocked": return "回答当前问题，或调整授权方案";
    case "decision": return work?.request?.kind === "approval" ? "回答当前 Approval Request" : "回答当前 Question Request";
    case "interrupted": return "从当前进度继续（running → running）";
    default:
      switch (itemStage(work, live)) {
        case "todo": return "立即执行这个任务（todo → running）";
        case "settled": return "基于当前结果发起后续工作";
        default: return "调整当前执行方向（steering）";
      }
  }
}

export function replySuggestion(work, live = {}) {
  switch (attentionReason(work, live)) {
    case "ready": return "继续修改：";
    case "blocked": return "回答问题：";
    case "decision": return work?.request?.kind === "approval" ? "补充授权约束：" : "回答这个选择：";
    case "interrupted": return "从当前进度继续";
    default:
      switch (itemStage(work, live)) {
        case "todo": return "立即执行这个任务";
        case "settled": return "基于这个结果继续：";
        default: return "调整当前方向：";
      }
  }
}

// Descriptors are created at render time and never persisted. Structured options are Replies.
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
      option: `continue:${candidate.task_ref}`,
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
      option: `continue:${taskRef}`,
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
    label: "Answer",
    description: "回答这个问题",
  }];
}

export function workSuggestions(work, live = {}) {
  const stage = itemStage(work, live);
  const out = [];
  if (stage === "needs" && canAccept(work)) {
    out.push({ option: "accept", label: work?.request?.kind === "approval" ? "Approve" : "Accept" });
  }
  if (work?.request?.kind === "question") {
    out.push(...questionChoices(work.request.context, work.request.task_ref, work.request.candidate_states ?? null));
  }
  out.push({ option: "reply", label: "Reply", message: replySuggestion(work, live) });
  if (stage !== "settled" && work?.request) out.push({ option: "drop", label: work.request.kind === "approval" ? "Reject" : "Drop" });
  if (stage !== "settled") out.push({ option: "archive", label: "Close" });
  return out;
}

const byId = (a, b) => String(a.id).localeCompare(String(b.id));
const requestTime = (work) => work.requests?.length
  ? Math.min(...work.requests.map((request) => time(request.created_at)))
  : 0;
const taskTime = (work, fields) => {
  for (const field of fields) {
    const value = numericTime(work.task?.[field]);
    if (value) return value;
  }
  return 0;
};

export function itemGroup(items) {
  const all = (Array.isArray(items) ? items : []).filter((item) => item?.id && item.stage);
  const needsTime = (work) => requestTime(work) || taskTime(work, ["ready_at", "created_at"]);
  return {
    needs: all.filter((item) => item.stage === "needs").sort((a, b) => needsTime(a) - needsTime(b) || byId(a, b)),
    todo: all.filter((item) => item.stage === "todo")
      .sort((a, b) => taskTime(a, ["created_at", "queued_at"]) - taskTime(b, ["created_at", "queued_at"]) || byId(a, b)),
    working: all.filter((item) => item.stage === "working")
      .sort((a, b) => taskTime(b, ["started_at", "created_at"]) - taskTime(a, ["started_at", "created_at"]) || byId(a, b)),
    settled: all.filter((item) => item.stage === "settled")
      .sort((a, b) => taskTime(b, ["done_at", "ready_at", "created_at"]) - taskTime(a, ["done_at", "ready_at", "created_at"]) || byId(a, b)),
  };
}

const prefixed = (machine, address) => machine && address && !String(address).includes("/")
  ? `${machine}/${address}`
  : address ?? null;
const canonical = (value) => (typeof value === "string" || typeof value === "number") && String(value)
  ? String(value)
  : null;

function matchingKey(id, groups) {
  if (!id) return null;
  const matches = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const task of group?.tasks ?? []) {
      if (canonical(task.ref) === id) matches.push({ group, task });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

// Navigation and Receipt association share the canonical Task ref; no Decision linkage is required.
export function taskTarget(work, groups, detail = null) {
  const ref = canonical(work?.task_ref ?? work?.task?.ref);
  if (!ref) return null;
  if (work.receipt && canonical(work.receipt.task?.id) !== ref) return null;
  const linked = matchingKey(ref, groups);
  if (!linked) return null;
  const group = linked.group;
  const task = { ...linked.task, ...detail };
  if (typeof group.folder !== "string" || !group.folder) return null;
  const machine = group.machine ?? task.machine ?? null;
  const last = task.agents?.at(-1);
  const live = Array.isArray(task.live) ? task.live : [];
  const localRole = (role) => Boolean(role && !["driver", "worker"].includes(role));
  const driver = live.find((agent) => typeof agent === "string"
    ? Boolean(agent)
    : agent?.address && !localRole(agent.role));
  const address = typeof driver === "string" ? driver : driver?.address ?? last?.address;
  const slug = group.slug ?? task.key?.split("#")[0];
  return {
    work: work.id,
    request: work.request_id ?? null,
    playbook: task.playbook ?? work.playbook ?? null,
    space: work.space ?? task.space ?? null,
    ref: String(task.ref),
    title: task.title ?? work.title,
    state: task.state ?? null,
    created_at: task.created_at ?? null,
    status: task.status ?? null,
    needs: task.needs ?? null,
    why: task.why ?? work.why ?? null,
    folder: group.folder,
    worktree: task.worktree ?? null,
    machine,
    branch: task.branch ?? null,
    base: task.base ?? null,
    start: task.start ?? null,
    base_set: task.base_set === true,
    agents: Array.isArray(task.agents) ? task.agents : [],
    live,
    depends_on: Array.isArray(task.depends_on) ? task.depends_on : [],
    reason: task.reason ?? task.held ?? null,
    queued_at: task.queued_at ?? null,
    scheduled_for: task.scheduled_for ?? null,
    progress: task.progress ?? null,
    proof: task.proof ?? null,
    terminal: prefixed(machine, address),
    key: slug && task.id !== undefined ? { machine, folder: group.folder, slug, id: task.id } : null,
    log: last?.log ? { path: last.log, kind: last.agent ?? null } : null,
    note: address ? null : "This task hasn't started.",
  };
}

// A Task's terminals are its driver and the workers it launched. A terminal is a worker when it
// hangs under another of the Task's own terminals, or when its role label says so; the driver is
// the one the service started. Read by label alone, a sub-agent launched from the driver — it
// usually carries no role of its own — becomes a second driver: no tab of its own, and the Driver
// tab it does open is taken back. Open terminals get dynamic tabs; closed ones stay in Detail.
const helperRole = (role) => Boolean(role) && role !== "driver" && role !== "worker";

export function taskAgents(target, terms = []) {
  const key = target?.key;
  const label = key ? `${key.slug}#${key.id}` : null;
  const own = new Set(label ? terms.filter((term) => term.labels?.[LABELS.task] === label).map((term) => term.address) : []);
  const isWorker = (address, parent, role) => address !== target?.terminal
    && (Boolean(parent && own.has(parent)) || helperRole(role));
  const byAddress = new Map();
  for (const raw of Array.isArray(target?.live) ? target.live : []) {
    const agent = typeof raw === "string" ? { address: raw } : raw;
    if (agent?.address && isWorker(agent.address, agent.parent, agent.role)) byAddress.set(agent.address, agent);
  }
  if (label) for (const term of terms) {
    if (term.state !== "live" || term.labels?.[LABELS.task] !== label || !currentTerminal(target, term)) continue;
    if (!isWorker(term.address, term.parent, term.labels?.[LABELS.role])) continue;
    const old = byAddress.get(term.address) ?? {};
    byAddress.set(term.address, { ...old, address: term.address, role: old.role ?? term.labels?.[LABELS.role], status: old.status ?? term.status });
  }
  return [...byAddress.values()].filter((agent) => agent.address);
}
