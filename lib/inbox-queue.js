// Pure, read-only projections for mods/collie-inbox. No herdr/service imports and no second state machine.
export { orphanTickets } from "../core/inbox-projection.js";
const time = (value) => Date.parse(value ?? "") || 0;

// The one human queue: waiting Decisions, by priority then age. Holds sink.
export function waitingQueue(decisions) {
  return decisions.filter((d) => d?.state === "waiting").sort((a, b) =>
    Number(Boolean(a.hold)) - Number(Boolean(b.hold))
    || (a.priority?.value ?? 5) - (b.priority?.value ?? 5)
    || time(a.decided_at ?? a.card?.created_at) - time(b.decided_at ?? b.card?.created_at)
    || String(a.id).localeCompare(String(b.id)));
}

export const workingDecisions = (decisions) => decisions
  .filter((d) => d?.state === "open")
  .sort((a, b) => time(b.decided_at) - time(a.decided_at) || String(a.id).localeCompare(String(b.id)));

// Settled is the Decision's terminal state (with a settled record), never "done history".
export const settledDecisions = (decisions) => decisions
  .filter((d) => d?.state === "settled" || Boolean(d?.settled))
  .sort((a, b) => time(b.settled?.at ?? b.decided_at) - time(a.settled?.at ?? a.decided_at));

export const workingCount = (decisions) => workingDecisions(decisions).length;

// Work states. The person's four states are the projection; the Decision machine has three.
export const STAGE_WORD = {
  needs: "Needs you", todo: "Todo", working: "Working", settled: "Settled",
};

// A waiting Decision whose Card is an accept/rework (its task said ready) is the positive one.
export const ticketNeed = (decision, target = null) =>
  decision?.receipt_ref || decision?.card?.kind === "accept" || target?.state === "ready" ? "ready" : "needs";

// The Task name is stable. Cards describe the current human choice; Receipt summaries belong to delivery history.
export function taskTitle(decision, target = null) {
  const spawn = decision?.actions?.find((action) => action.kind === "spawn_task")?.spawn;
  return String(target?.title ?? decision?.title ?? spawn?.title ?? decision?.why ?? ticketRef(decision, target));
}

// Show real Task refs or Decision IDs; never fabricate project prefixes.
export function ticketRef(decision, target = null) {
  const ref = target?.ref ?? decision?.run?.task_ref;
  return ref ? String(ref).toUpperCase() : String(decision.id);
}

export function originLabel(decision) {
  const origin = decision?.origin_info;
  if (!origin) return null;
  if (origin.kind === "human" || origin.source === "chat") return "Chat";
  if (origin.source === "gitlab") return "GitLab";
  return origin.source ? String(origin.source) : "Event";
}

// A pending Ticket is the Ticket's Coordinator phase, not another Work state or Ledger entity.
export function coordinatorProgress(decision, decisions, now = Date.now()) {
  if (!decision?.pending) return null;
  const pending = (Array.isArray(decisions) ? decisions : []).filter((item) => item?.pending && item.space === decision.space)
    .sort((a, b) => time(a.decided_at) - time(b.decided_at) || String(a.id).localeCompare(String(b.id)));
  const position = pending.findIndex((item) => item.id === decision.id) + 1;
  if (!position) return null;
  if (position > 1) return `Coordinator queue #${position}`;
  const elapsed = Math.max(0, Math.floor((now - time(decision.decided_at)) / 1000));
  return `Coordinating ${elapsed}s`;
}

export function filterBySpace(decisions, filter = "current", currentSpace = null) {
  if (filter === "all") return [...(Array.isArray(decisions) ? decisions : [])];
  const space = filter === "current" ? currentSpace : filter;
  return (Array.isArray(decisions) ? decisions : []).filter((decision) => decision?.space === space);
}

// Queue dependencies are metadata on a todo Task, never another Task state.
export function todoReason(target, decision) {
  if (target?.reason) return target.reason;
  const dependsOn = Array.isArray(target?.depends_on) ? target.depends_on : [];
  if (dependsOn.length) return `after ${dependsOn.join(", ")}`;
  if (target?.state === "todo") return "not started";
  return decision?.why ?? null;
}

// The only Task states visible to Collie.
export function taskLifecycle(task) {
  const state = String(task?.state ?? "");
  return state === "running" || state === "ready" || state === "done" ? state : "todo";
}

// Only working/blocked agents are active. An open but idle terminal is history, not Working.
export function liveRoles(target, terminals = []) {
  const key = target?.key;
  const label = key ? `${key.slug}#${key.id}` : null;
  const record = Array.isArray(target?.live) ? target.live : [];
  const terms = label ? terminals.filter((k) => k.state === "live" && k.labels?.["herdr.task"] === label) : [];
  const active = (status) => status === "working" || status === "blocked";
  const has = (role) => record.some((a) => a.role === role && active(a.status))
    || terms.some((k) => k.labels?.["herdr.role"] === role && active(k.status));
  const helper = (role) => Boolean(role) && role !== "driver" && role !== "worker";
  const driver = record.some((a) => !helper(a.role) && active(a.status))
    || terms.some((k) => !helper(k.labels?.["herdr.role"]) && active(k.status));
  const blocked = record.some((a) => a.status === "blocked") || terms.some((k) => k.status === "blocked");
  const other = record.some((a) => helper(a.role) && !["reviewer", "verifier"].includes(a.role) && active(a.status))
    || terms.some((k) => helper(k.labels?.["herdr.role"]) && !["reviewer", "verifier"].includes(k.labels?.["herdr.role"]) && active(k.status));
  return { driver, reviewer: has("reviewer"), verifier: has("verifier"), other, blocked };
}

// live: { driver, reviewer, verifier, blocked } from the Work's live agents.
// Decision settled/waiting wins first, then live blocked/roles, then Task ready/done/running.
// A stopped running Task needs the person; an open idle terminal does not count as live work.
// Done without a settled Decision remains Settled.
// An unreadable task_ref retains Working history; an unrelated open Decision is Todo.
export function ticketStage(decision, target, live = {}) {
  const state = decision?.state;
  if (state === "settled" || decision?.settled) return "settled";
  if (state === "waiting") return "needs";
  if (live.blocked) return "needs";
  if (live.driver || live.reviewer || live.verifier || live.other) return "working";
  const lifecycle = taskLifecycle(target);
  if (lifecycle === "ready") return "needs";
  if (lifecycle === "done") return "settled";
  if (lifecycle === "running" && (target?.status === "needs" || target?.needs === "stopped")) return "needs";
  if (lifecycle === "running") return "working";
  // A task_ref without a readable task (remote, ended, or a seeded ticket) still means a Work ran.
  if (decision?.run?.task_ref && (!target || !target.state)) return "working";
  return "todo";
}

const ATTENTION_WORD = { ready: "Ready", blocked: "Blocked", decision: "Decision", interrupted: "Interrupted" };

export function attentionReason(decision, target, live = {}) {
  if (ticketStage(decision, target, live) !== "needs") return null;
  if (ticketNeed(decision, target) === "ready") return "ready";
  if (live.blocked) return "blocked";
  if (decision?.state === "waiting") return "decision";
  if (target?.state === "running" && (target.status === "needs" || target.needs === "stopped")) return "interrupted";
  return "decision";
}

const SETTLED_WORD = {
  accepted: "Accepted", archived: "Archived", dropped: "Dropped",
  superseded: "Superseded", expired: "Expired", failed: "Failed",
};

export function workLabel(decision, target, live = {}) {
  const stage = ticketStage(decision, target, live);
  const reason = attentionReason(decision, target, live);
  if (stage === "settled" && SETTLED_WORD[decision?.settled?.outcome]) {
    return `${STAGE_WORD[stage]} · ${SETTLED_WORD[decision.settled.outcome]}`;
  }
  return reason ? `${STAGE_WORD[stage]} · ${ATTENTION_WORD[reason]}` : STAGE_WORD[stage] ?? stage;
}

export function availableActions(decision, target, live = {}) {
  const stage = ticketStage(decision, target, live);
  const actions = [];
  if (attentionReason(decision, target, live) === "ready") actions.push("accept");
  actions.push("reply");
  if (stage !== "settled") actions.push("archive");
  return actions;
}

export function replyAction(decision, target, live = {}) {
  switch (attentionReason(decision, target, live)) {
    case "ready": return "继续修改或再次执行（ready → running）";
    case "blocked": return "回答当前问题，或调整授权方案";
    case "decision": return "回答当前 Decision Card";
    case "interrupted": return "从当前进度继续（running → running）";
    default:
      switch (ticketStage(decision, target, live)) {
        case "todo": return "立即执行这个任务（todo → running）";
        case "settled": return "基于当前结果发起后续工作";
        default: return "调整当前执行方向（steering）";
      }
  }
}

export function replySuggestion(decision, target, live = {}) {
  switch (attentionReason(decision, target, live)) {
    case "ready": return "继续修改：";
    case "blocked": return "回答问题：";
    case "decision": return "回答这个选择：";
    case "interrupted": return "从当前进度继续";
    default:
      switch (ticketStage(decision, target, live)) {
        case "todo": return "立即执行这个任务";
        case "settled": return "基于这个结果继续：";
        default: return "调整当前方向：";
      }
  }
}

// All has four fixed groups: Needs you / Todo / Working / Settled.
const needOrder = (a, b) => Number(Boolean(a.decision.hold)) - Number(Boolean(b.decision.hold))
  || (a.decision.priority?.value ?? 5) - (b.decision.priority?.value ?? 5)
  || time(a.decision.decided_at ?? a.decision.card?.created_at) - time(b.decision.decided_at ?? b.decision.card?.created_at)
  || String(a.decision.id).localeCompare(String(b.decision.id));

export function ticketGroup(items) {
  const all = (Array.isArray(items) ? items : []).filter((x) => x?.decision && x.stage);
  const when = (x) => time(x.decision.decided_at);
  const byId = (a, b) => String(a.decision.id).localeCompare(String(b.decision.id));
  return {
    needs: all.filter((x) => x.stage === "needs").sort(needOrder),
    todo: all.filter((x) => x.stage === "todo").sort((a, b) => when(a) - when(b) || byId(a, b)),
    working: all.filter((x) => x.stage === "working").sort((a, b) => when(b) - when(a) || byId(a, b)),
    settled: all.filter((x) => x.stage === "settled")
      .sort((a, b) => time(b.decision.settled?.at ?? b.decision.decided_at) - time(a.decision.settled?.at ?? a.decision.decided_at) || byId(a, b)),
  };
}

const prefixed = (machine, address) => machine && address && !String(address).includes("/")
  ? `${machine}/${address}`
  : address ?? null;

function matchingTask(receipt, groups) {
  const id = receipt?.task?.id;
  if ((typeof id !== "string" && typeof id !== "number") || !String(id)) return null;
  return matchingKey(String(id), groups);
}

// Decision.run.task_ref and Receipt.task.id are the task's canonical ref (for example COLL-42).
function matchingKey(id, groups) {
  if (!id) return null;
  const matches = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const task of group?.tasks ?? []) {
      if (task.ref !== undefined && String(task.ref) === id) matches.push({ group, task });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

// A navigation link, not a second state: it is resolved only when a row is opened.
export function taskTarget(decision, receipt, groups, detail = null) {
  if (!decision?.id) return null;
  const found = receipt?.decision_ref === decision.id ? matchingTask(receipt, groups) : null;
  const linked = found ?? matchingKey(decision.run?.task_ref, groups);
  if (!linked) return null;
  const group = linked.group;
  const task = { ...linked.task, ...detail };
  if (typeof group.folder !== "string" || !group.folder) return null;
  const machine = group.machine ?? task.machine ?? null;
  const last = task.agents?.at(-1);
  const live = Array.isArray(task.live) ? task.live : [];
  const localRole = (role) => Boolean(role && !["driver", "worker"].includes(role));
  // The ticket's fixed terminal is the driver. Role agents are separate hc children; their
  // tabs are opened from the live role list, not by stealing the driver's terminal block.
  const driver = live.find((agent) => typeof agent === "string"
    ? Boolean(agent)
    : agent?.address && !localRole(agent.role));
  // With no live driver, only the driver's own history may supply the Terminal. A role agent is
  // always a separate role tab, never a fallback driver.
  const address = typeof driver === "string" ? driver : driver?.address ?? last?.address;
  const spawn = decision.actions?.find((a) => a.kind === "spawn_task")?.spawn;
  return {
    decision: decision.id,
    project: spawn?.project ?? null,
    playbook: task.playbook ?? decision.playbook?.id ?? null,
    ref: String(task.ref),
    title: task.title ?? spawn?.title ?? decision.title ?? decision.why,
    state: task.state ?? null,
    status: task.status ?? null,
    needs: task.needs ?? null,
    why: task.why ?? null,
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
    key: (group.slug ?? task.key?.split("#")[0]) && task.id !== undefined
      ? { machine, folder: group.folder, slug: group.slug ?? task.key.split("#")[0], id: task.id }
      : null,
    log: last?.log ? { path: last.log, kind: last.agent ?? null } : null,
    note: address ? null : "This task hasn't started.",
  };
}

const driverRole = (role) => !role || role === "driver" || role === "worker";

// Open role terminals get dynamic tabs. Closed terminals remain available through Detail history.
export function taskAgents(target, terms = []) {
  const key = target?.key;
  const label = key ? `${key.slug}#${key.id}` : null;
  const byAddress = new Map();
  for (const raw of Array.isArray(target?.live) ? target.live : []) {
    const agent = typeof raw === "string" ? { address: raw, role: "worker" } : raw;
    if (agent?.address) byAddress.set(agent.address, agent);
  }
  if (label) for (const term of terms) {
    if (term.state !== "live" || term.labels?.["herdr.task"] !== label) continue;
    const old = byAddress.get(term.address) ?? {};
    byAddress.set(term.address, { ...old, address: term.address, role: old.role ?? term.labels?.["herdr.role"] ?? "worker", status: old.status ?? term.status });
  }
  return [...byAddress.values()].filter((agent) => agent.address && !driverRole(agent.role));
}