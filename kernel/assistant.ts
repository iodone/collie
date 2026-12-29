import { resolve } from "node:path";
import { Ledger, ledgerId } from "./ledger.ts";
import type { Dispatch } from "./ingress.ts";
import { aboutOf, factRef, occurrenceKey, projectInput, sameObject } from "./input-shape.ts";
import { askOf } from "../protocol/invariants.mjs";
import { applyGuard, checkBudget, checkPriorityChange, nextHops } from "../protocol/invariants.mjs";
import { RECENT_DECISIONS_MAX, SNAPSHOT_BYTES_MAX } from "../protocol/constants.mjs";
import { loadProtocol } from "../protocol/validate.mjs";

type Json = Record<string, any>;
export interface AssistantResult {
  decision: Json | null;
  request: Json | null;
  message: string | null;
  /** "This does not belong on the work surface": closes the lane, spawns nothing, notifies. */
  dismissed?: Json | null;
}
export interface CoordinateOptions {
  ledger: Ledger;
  ruleset: Json;
  decide: (job: Json) => Promise<Partial<AssistantResult>> | Partial<AssistantResult>;
  now?: () => Date;
  spaceNote?: string;
  running?: Json[];
  activeTasks?: Json[];
  /** Every Task the caller knows, including done ones: moot checks need the finished state. */
  knownTasks?: Json[];
  rolePromptRef?: string;
  /** The CLI skill's file: its name and description reach the Assistant, its body only when it reads it. */
  cliSkillRef?: string;
  policy?: string;
  origin?: "event" | "human";
  decided_by?: "system" | "assistant" | "human";
  playbook?: { name: string; version: number };
  catalog?: Json;
  ignoreBudget?: boolean;
  /** What each active Task is about (task_ref → Message object), so a spawn cannot duplicate it. */
  taskObjects?: Record<string, { kind: string; id: string }>;
  /** The Space folder root's own AGENTS.md / CLAUDE.md, truncated, with their paths. */
  workspaceGuide?: { path: string; text: string }[];
}

const protocol = await loadProtocol(resolve(new URL("../protocol", import.meta.url).pathname));
const assertValid = (value: unknown, urn: string) => {
  const result = protocol.validate(value, urn);
  if (!result.valid) throw new Error(`${urn}: ${JSON.stringify(result.errors)}`);
};
const inputOf = (dispatch: Dispatch): Json => dispatch.input;

function activeItems(
  ledger: Ledger, space: string, rawTasks: Json[], at: string,
  taskObjects: Record<string, Json> = {},
  knownTasks: Json[] = rawTasks,
): Json[] {
  const tasks = rawTasks.filter((task) => task?.space === space && task?.state !== "done" && task?.ref);
  const activeTasks = tasks.sort((a, b) => String(a.ref).localeCompare(String(b.ref))).map((task) => {
    const decision = ledger.ofTask("decision", task.ref).findLast((item) => item.space === space);
    const spawn = decision?.actions?.find((action: Json) => action.kind === "spawn_task")?.spawn;
    return {
      decision_id: decision?.id ?? task.decision_id ?? null,
      task_ref: String(task.ref),
      request_id: null,
      context_ref: task.context_ref ?? null,
      kind: decision?.run?.kind ?? (["build", "review", "verify"].includes(task.kind) ? task.kind : null),
      goal: String(task.title ?? task.ref).slice(0, 200),
      detail_ref: task.brief_ref ?? spawn?.brief_ref ?? null,
      task_state: task.state,
      covered_revision: task.start ? { kind: "git", value: String(task.start) } : null,
    };
  });
  const activeRequests = ledger.pendingAsks(at, { tasks: knownTasks, taskObjects })
    .filter((ask) => ask.space === space)
    .sort((a, b) => String(a.decided_at).localeCompare(String(b.decided_at)) || String(a.id).localeCompare(String(b.id)))
    .map((ask) => {
      const question = askOf(ask)!;
      return {
        decision_id: question.action_ref?.split(":")[0] ?? null,
        task_ref: question.task_ref ?? null,
        request_id: ask.id,
        context_ref: question.context_ref ?? null,
        kind: null,
        goal: String(question.prompt).slice(0, 200),
        detail_ref: null,
        task_state: tasks.find((task) => task.ref === question.task_ref)?.state ?? null,
        covered_revision: null,
      };
    });
  return [...activeTasks, ...activeRequests];
}

/** One immutable question payload: what the question is about and what continuing each candidate
 *  Task would do. Choices are derived at render time from this payload, never stored here. */
function questionContext(
  space: string,
  at: string,
  object: { kind?: string; id?: string; url?: string } | null | undefined,
  input: Json,
  candidates: Json[],
): { ref: string; payload: Json } {
  const id = ledgerId("ctx");
  const payload = {
    id,
    space,
    created_at: at,
    object: {
      kind: typeof object?.kind === "string" ? object.kind : "none",
      id: typeof object?.id === "string" ? object.id : String(input.id ?? ""),
      url: typeof object?.url === "string"
        ? object.url
        : sameObject(object, input.object) && typeof input.object?.url === "string" ? input.object.url : null,
    },
    event: {
      revision: input.revision ?? null,
      data_ref: input.data_ref ?? null,
    },
    candidates: candidates.map((item) => {
      const taskRef = String(item.task_ref ?? "");
      const state = item.task_state ?? null;
      return {
        task_ref: taskRef,
        state,
        effect: {
          kind: "continue",
          task_ref: taskRef,
          from_state: state,
          to_state: "running",
          summary: `继续 ${taskRef}${state ? `（${state}）` : ""}，重新处理这个对象`,
        },
      };
    }),
  };
  return { ref: factRef("context", id), payload };
}

/** A gate that already knows the answer must act on it, not ask: one active Task is continued. */
function directContinuation(
  ledger: Ledger,
  dispatch: Dispatch,
  options: CoordinateOptions,
  ruleset: Json,
  origin: "event" | "human",
  at: string,
  proposal: Json,
  target: string,
  why: string,
  round: number,
  message: string | null = null,
): AssistantResult {
  const candidate = buildDecision(dispatch, { ...options, origin }, at, inputOf(dispatch).id ?? null, {
    why: why.slice(0, 140),
    actions: [],
    run: { kind: proposal.run?.kind ?? "build", task_ref: target },
    ...(proposal.playbook ? { playbook: proposal.playbook } : {}),
    ...(proposal.repodir ? { repodir: proposal.repodir } : {}),
  }, round, "system");
  const decision = applyGuard(candidate, ruleset, { authoritative: { hops: candidate.occurrence.hops } }).decision;
  assertValid(decision, "urn:collie:decision:v2");
  const result = { decision, request: null, message };
  assertValid(result, "urn:collie:assistant-result:v1");
  ledger.append("decision", decision);
  return result;
}

/** Active Tasks (running / ready) that already cover this object, by ref. One owner for the rule:
 * the spawn gate asks it, over the list of Tasks it was given. */
export function boundTasks(
  tasks: { ref: string; state: string }[],
  object: { kind?: string; id?: string } | null | undefined,
  objects: Record<string, { kind?: string; id?: string }>,
): string[] {
  if (!object || typeof object.kind !== "string" || object.kind === "none" || typeof object.id !== "string") return [];
  return tasks
    .filter((task) => task.ref && (task.state === "running" || task.state === "ready"))
    .filter((task) => sameObject(objects[task.ref], object))
    .map((task) => task.ref);
}

/** A directory a Decision, a item or a Chat result names has to be an absolute path (or ~/…);
 * one owner for the shape, so every way into a Decision refuses the same things. */
export function assertRepodir(value: unknown): string {
  if (typeof value !== "string" || !/^(\/|~\/)/.test(value)) throw new Error("invalid repodir");
  return value;
}

/** An ask is a Decision whose action asks the person. The fact is a judgment like any other. */
function buildAsk(
  dispatch: Dispatch,
  at: string,
  inputRef: string | null,
  createdBy: "assistant" | "system",
  proposal: Json,
): Json {
  if (!dispatch.space) throw new Error("an ask requires a resolved space");
  const input = inputOf(dispatch);
  const prompt = String(proposal.prompt ?? "").slice(0, 200);
  return {
    id: ledgerId("dc"),
    key: input.source === "human" ? input.key : `${input.source}:${input.key}`,
    space: dispatch.space,
    origin: input.source === "human" ? "human" : "event",
    input_ref: inputRef,
    why: (prompt || "需要人回答").slice(0, 140),
    decided_by: createdBy,
    decided_at: at,
    occurrence: {
      object_key: occurrenceKey(input), kind: input.object?.kind ?? "none", round: 1, hops: input.hops ?? 0,
    },
    actions: [{
      kind: "ask", risk_tags: [],
      ask: {
        kind: proposal.kind, prompt,
        context_ref: proposal.context_ref ?? null, task_ref: proposal.task_ref ?? null,
        receipt_ref: proposal.receipt_ref ?? null, action_ref: proposal.action_ref ?? null,
      },
    }],
    risk: { tags: [], requires_approval: false },
    run: { kind: "build", task_ref: null },
    ...(proposal.supersedes_ref ? { supersedes_ref: proposal.supersedes_ref } : {}),
  };
}

function buildDecision(
  dispatch: Dispatch,
  options: CoordinateOptions,
  at: string,
  inputRef: string | null,
  proposal: Json,
  round: number,
  decidedBy: "system" | "assistant" | "human" = options.decided_by ?? "assistant",
): Json {
  if (!dispatch.space) throw new Error("decision requires a resolved space");
  const input = inputOf(dispatch);
  const run = { kind: proposal.run?.kind ?? "build", task_ref: proposal.run?.task_ref ?? null };
  const proposalAction = proposal.actions?.find((action: Json) => action.kind === "propose_policy");
  // The repository directory a Task runs in: the Decision may name one, the spawn action says it
  // (null there means "the Space folder is the repository"), else the message it answers.
  const spawnRepodir = proposal.actions?.find((action: Json) => action.kind === "spawn_task")?.spawn?.repodir;
  const repodir = proposal.repodir
    ?? (typeof spawnRepodir === "string" ? spawnRepodir : undefined)
    ?? input.repodir;
  if (repodir !== undefined) assertRepodir(repodir);
  return {
    id: ledgerId("dc"),
    key: input.source === "human" ? input.key : `${input.source}:${input.key}`,
    space: dispatch.space,
    origin: options.origin ?? (input.source === "human" ? "human" : "event"),
    playbook: proposal.playbook ?? options.playbook ?? null,
    space_candidates: input.space_candidates ?? [dispatch.space],
    input_ref: inputRef,
    why: proposal.why,
    decided_by: decidedBy,
    decided_at: at,
    occurrence: {
      object_key: occurrenceKey(input),
      kind: input.object?.kind ?? "none",
      round,
      hops: input.hops ?? 0,
    },
    ...(repodir ? { repodir } : {}),
    actions: proposal.actions,
    risk: { tags: [], requires_approval: false },
    run,
    proposal: proposalAction?.rule ? { ...proposalAction.rule } : null,
    ...(proposal.supersedes_ref ? { supersedes_ref: proposal.supersedes_ref } : {}),
  };
}

function validateApproval(request: Json | null, decision: Json | null): void {
  const ask = askOf(request);
  if (ask?.kind !== "approval") return;
  const match = typeof ask.action_ref === "string" ? /^(.+):(\d+)$/.exec(ask.action_ref) : null;
  const index = match ? Number(match[2]) : -1;
  if (!decision || match?.[1] !== decision.id || !decision.actions[index]) {
    throw new Error("approval action_ref must identify an action in the returned Decision");
  }
}

export function recordOnlyRequest(dispatch: Dispatch, at: string): Json {
  return systemQuestion(dispatch, at, `hops ${inputOf(dispatch).hops ?? 0} 超过上限，请检查这条链`, inputOf(dispatch).id ?? null);
}

/** A Question the system raises on its own: a structural fact is missing, so it asks instead of guessing. */
export function systemQuestion(
  dispatch: Dispatch,
  at: string,
  prompt: string,
  inputRef: string | null = null,
  refs: { task_ref?: string | null; receipt_ref?: string | null } = {},
): Json {
  const ask = buildAsk(dispatch, at, inputRef, "system", { kind: "question", prompt: prompt.slice(0, 200), ...refs });
  assertValid(ask, "urn:collie:decision:v2");
  return ask;
}

export async function coordinate(dispatch: Dispatch, options: CoordinateOptions): Promise<AssistantResult> {
  if (dispatch.kind !== "assistant") throw new Error(`coordinate only accepts assistant dispatches, got ${dispatch.kind}`);
  if (!dispatch.space) throw new Error("coordinate requires a resolved space");
  const { ledger, ruleset, decide } = options;
  const at = (options.now ?? (() => new Date()))().toISOString();
  const input = inputOf(dispatch);
  const origin = options.origin ?? (input.source === "human" ? "human" : "event");
  const objectKeyOfInput = occurrenceKey(input);
  const nextRound = () => ledger.ofObjectKey("decision", objectKeyOfInput).length + 1;

  // What the budget counts is wake-ups: every Decision and Request an earlier judgment left, one
  // per input.
  // The window the budget counts, a second wider: the column is text, the invariant parses it.
  const budget = checkBudget(ledger.since("decision", new Date(Date.parse(at) - (ruleset.budget.window_minutes * 60 + 1) * 1000).toISOString()), at, {
    limit: ruleset.budget.per_hour, window_minutes: ruleset.budget.window_minutes,
  });
  if (origin === "event" && !budget.allowed && !options.ignoreBudget) {
    const candidate = buildDecision(dispatch, { ...options, origin }, at, input.id ?? null, {
      why: `全局预算 ${budget.used}/${budget.limit}，本次不唤醒 assistant`,
      actions: [{ kind: "noop", risk_tags: [] }],
      run: { kind: "build", task_ref: null },
    }, nextRound(), "system");
    const decision = applyGuard(candidate, ruleset, { authoritative: { hops: input.hops ?? 0 } }).decision;
    const result = { decision, request: null, message: null };
    assertValid(result, "urn:collie:assistant-result:v1");
    ledger.append("decision", decision);
    return result;
  }

  const candidates = input.space_candidates ?? [dispatch.space];
  const recent = ledger.recentInSpace("decision", dispatch.space, RECENT_DECISIONS_MAX).map((decision) => ({
    decision_id: decision.id, object_key: decision.occurrence.object_key, why: decision.why,
  }));
  // The snapshot the Assistant reads is capped; the spawn gate has to see every active Task, or
  // a Task past the cap stops refusing a second one beside it.
  const activeAll = activeItems(
    ledger, dispatch.space, options.activeTasks ?? [], at, options.taskObjects ?? {},
    options.knownTasks ?? options.activeTasks ?? [],
  );
  // An event starts a new round. While the previous round's Task is still running this one is not
  // dispatched at all: two agents on one object is never what an event asked for. A receipt is
  // not an event about an object — it reports work under way and continues it.
  const isEvent = origin === "event" && aboutOf(input) !== "receipt";
  if (isEvent) {
    const running = boundTasks(
      activeAll.filter((item: Json) => item.task_state === "running")
        .map((item: Json) => ({ ref: String(item.task_ref ?? ""), state: "running" })),
      input.object, options.taskObjects ?? {},
    );
    if (running.length) {
      const candidate = buildDecision(dispatch, { ...options, origin }, at, input.id ?? null, {
        why: `上一轮 ${running.join("、")} 还在跑，这一轮不派`.slice(0, 140),
        actions: [{ kind: "noop", risk_tags: [] }],
        run: { kind: "build", task_ref: null },
      }, nextRound(), "system");
      const decision = applyGuard(candidate, ruleset, { authoritative: { hops: input.hops ?? 0 } }).decision;
      const result = { decision, request: null, message: null };
      assertValid(result, "urn:collie:assistant-result:v1");
      ledger.append("decision", decision);
      return result;
    }
  }
  const active = activeAll.slice(0, RECENT_DECISIONS_MAX);
  // A source declares the current version of what it talks about; a Task declares what it covered.
  // Same kind and different value means the Task's conclusion is out of date.
  const eventRevision = input.revision ?? null;
  const stale = eventRevision
    ? active.filter((item) => item.task_ref && item.covered_revision
      && item.covered_revision.kind === eventRevision.kind
      && item.covered_revision.value !== eventRevision.value)
      .map((item) => ({
        task_ref: item.task_ref, kind: eventRevision.kind,
        covered: item.covered_revision.value, current: eventRevision.value,
      }))
    : [];
  const queue = active.map((item) => ({
    task_ref: item.task_ref, request_id: item.request_id, goal: item.goal,
  }));
  const job: Json = {
    created_at: at, origin, playbook: options.playbook ?? null,
    ...(options.catalog ? { catalog: options.catalog } : {}),
    space: {
      primary: dispatch.space, candidates,
      resolution: candidates.length === 1 ? "single" : "remembered",
    },
    message: projectInput(input),
    scope: { forbidden_expand: true, snapshot_bytes_max: SNAPSHOT_BYTES_MAX },
    snapshot: {
      bytes: 0, truncated: false, space_note: options.spaceNote ?? `${dispatch.space} · assistant`,
      queue, running: options.running ?? [], recent, active, stale,
      rules_version: ruleset.version,
      policy: options.policy ?? "",
      ...(options.workspaceGuide?.length ? { workspace_guide: options.workspaceGuide } : {}),
      budget: {
        scope: "global", limit: budget.limit, used: budget.used + (origin === "event" ? 1 : 0), remaining: budget.remaining - (origin === "event" ? 1 : 0),
        window_start: budget.window_start, reset_at: budget.reset_at,
      },
    },
    memory: { ledger_ref: ledger.ref, recent_decisions: recent.length },
    instruction: {
      role_prompt_ref: options.rolePromptRef ?? resolve(new URL("../templates/assistant.md", import.meta.url).pathname),
      output_contract: "urn:collie:assistant-result:v1",
      ...(options.cliSkillRef ? { cli_skill_ref: options.cliSkillRef } : {}),
    },
  };
  if (Buffer.byteLength(JSON.stringify(job.snapshot)) > SNAPSHOT_BYTES_MAX) {
    job.snapshot.truncated = true;
    while (Buffer.byteLength(JSON.stringify(job.snapshot)) > SNAPSHOT_BYTES_MAX - 96) {
      if (job.snapshot.recent.length) job.snapshot.recent.pop();
      else if (job.snapshot.queue.length) job.snapshot.queue.pop();
      else if (job.snapshot.running.length) job.snapshot.running.pop();
      else if (job.snapshot.policy) job.snapshot.policy = job.snapshot.policy.slice(0, Math.max(0, job.snapshot.policy.length - 200));
      else if (job.snapshot.space_note) job.snapshot.space_note = job.snapshot.space_note.slice(0, Math.max(0, job.snapshot.space_note.length - 100));
      else if (job.snapshot.active.length) job.snapshot.active.pop();
      else if (job.snapshot.stale.length) job.snapshot.stale.pop();
      else if (job.snapshot.workspace_guide?.length) {
        // The guide is what lets the Assistant say where a repository lives, so it is trimmed
        // last: first shorten the text, then drop an entry.
        const last = job.snapshot.workspace_guide.at(-1)!;
        if (last.text.length > 200) last.text = last.text.slice(0, last.text.length - 200);
        else job.snapshot.workspace_guide.pop();
      }
      else break;
    }
  }
  job.snapshot.bytes = Buffer.byteLength(JSON.stringify(job.snapshot));
  if (job.snapshot.bytes > SNAPSHOT_BYTES_MAX) throw new Error("assistant snapshot exceeds 4KB");
  const output = await decide(structuredClone(job));
  if (!output || typeof output !== "object" || Array.isArray(output)) throw new Error("AssistantResult must be an object");
  const proposal = output.decision ?? null;
  const outputRequest = output.request ?? null;
  const naturalMessage = output.message ?? null;
  const dismissed = output.dismissed ?? null;
  if (!proposal && !outputRequest && naturalMessage === null && dismissed === null) {
    throw new Error("AssistantResult requires at least one non-null field");
  }
  if (origin !== "human" && naturalMessage !== null) throw new Error("natural message is allowed only for human origin");
  if (naturalMessage !== null && typeof naturalMessage !== "string") throw new Error("AssistantResult.message must be a string or null");
  if (dismissed !== null) {
    // A dismissal is a verdict, not a Decision: it records nothing, spawns nothing, and the
    // service closes the lane and tells the person once.
    if (proposal || outputRequest || naturalMessage !== null) {
      throw new Error("dismissed cannot be combined with a Decision, a Request or a message");
    }
    if (typeof dismissed !== "object" || Array.isArray(dismissed)
      || typeof dismissed.reason !== "string" || !dismissed.reason.trim() || dismissed.reason.length > 200) {
      throw new Error("AssistantResult.dismissed requires reason ≤ 200 chars");
    }
    const verdict = { decision: null, request: null, message: null, dismissed: { reason: dismissed.reason } };
    assertValid(verdict, "urn:collie:assistant-result:v1");
    return verdict;
  }

  let decision: Json | null = null;
  let request: Json | null = null;
  if (proposal) {
    if (typeof proposal !== "object" || Array.isArray(proposal)) throw new Error("AssistantResult.decision must be an object or null");
    if (!proposal.why || proposal.why.length > 140) throw new Error("assistant decision requires why ≤ 140 chars");
    if (!Array.isArray(proposal.actions)) throw new Error("assistant decision requires actions");
    const spawns = proposal.actions.filter((action: Json) => action.kind === "spawn_task");
    if (spawns.length > 1) throw new Error("a Decision allows one spawn_task action");
    const continuation = proposal.run?.task_ref != null || proposal.supersedes_ref != null;
    if (continuation && proposal.run?.task_ref == null) throw new Error("continuation requires run.task_ref");
    if (isEvent && continuation) throw new Error("an event starts a new round; it cannot continue a Task");
    if (continuation && spawns.length) throw new Error("continuation cannot spawn_task; continue the existing Task");
    // What an input is about decides what may be done with it. A receipt reports work already
    // under way: it can be continued, delivered, answered or left, never turned into a second
    // Task. One place says so, so every entry that judges a receipt is held to it.
    if (aboutOf(input) === "receipt" && spawns.length) {
      throw new Error("a receipt cannot spawn a Task; it continues the one it reports on");
    }
    // A Task the kernel knows is out of date may not be closed silently: continue it, or ask.
    // The subject object comes from the spawn's declaration first, then the Message's object.
    // When it names an object and Tasks carry their objects, only that object's Tasks are
    // candidates: another object's stale Task is not this message's to continue.
    const declared = spawns[0]?.spawn?.object;
    const subject = declared && typeof declared.kind === "string" ? declared : input.object;
    const realObject = (object: Json | null | undefined) => object
      && typeof object.kind === "string" && object.kind !== "none"
      && typeof object.id === "string" && object.id ? object : null;
    const allStaleRefs = stale.map((item) => item.task_ref);
    const hasTaskObjects = Object.keys(options.taskObjects ?? {}).length > 0;
    const subjectObject = realObject(subject);
    const staleCandidates = subjectObject && hasTaskObjects
      ? stale.filter((item) => sameObject(options.taskObjects?.[item.task_ref], subjectObject))
      : stale;
    const staleRefs = staleCandidates.map((item) => item.task_ref);
    const continuesStale = proposal.run?.task_ref != null && allStaleRefs.includes(proposal.run.task_ref);
    if (staleRefs.length && !continuesStale && !outputRequest && !isEvent) {
      // One active Task on the object is the answer already: continue it. Several active Tasks
      // (stale or not) are the person's choice, and the question carries every one of them.
      const scoped = Boolean(subjectObject && hasTaskObjects);
      const bound = scoped
        ? boundTasks(
          activeAll.filter((item: Json) => !item.request_id)
            .map((item: Json) => ({ ref: String(item.task_ref ?? ""), state: String(item.task_state ?? "") })),
          subjectObject,
          options.taskObjects ?? {},
        )
        : [];
      const candidates = scoped && bound.length ? bound : staleRefs;
      const directRef = scoped
        ? (candidates.length === 1 && staleRefs.includes(candidates[0]) ? candidates[0] : null)
        : (staleRefs.length === 1 ? staleRefs[0] : null);
      if (directRef) {
        return directContinuation(
          ledger, dispatch, options, ruleset, origin, at, proposal,
          directRef, `Task ${directRef} 的结论已过期，直接续接它重新处理`,
          nextRound(), naturalMessage,
        );
      }
      const staleItems = activeAll.filter((item: Json) => !item.request_id && candidates.includes(item.task_ref));
      const context = questionContext(dispatch.space, at, subjectObject ?? input.object, input, staleItems);
      const prompt = candidates.some((ref) => !staleRefs.includes(ref))
        ? `这个对象有多个活跃 Task：${candidates.join("、")}；要续接哪一个重新处理？`
        : `这些 Task 的结论已过期：${staleRefs.join("、")}；要续接哪一个重新处理？`;
      request = buildAsk(dispatch, at, input.id ?? null, "system", {
        kind: "question",
        prompt: prompt.slice(0, 200),
        task_ref: null,
        context_ref: context.ref,
      });
      const asked = { decision: null, request, message: naturalMessage };
      assertValid(request, "urn:collie:decision:v2");
      ledger.appendMany([
        { kind: "context", payload: context.payload },
        { kind: "decision", payload: request },
      ]);
      return asked;
    }
    // What this spawn is about: its own declaration first, then the Message's object. A human
    // Message names no object, so a spawn from chat declares one for this gate to see it.
    // A spawn about an object an active Task already covers is a second Task beside the first
    // round, not a new one: ask which to continue instead of creating it.
    const bound = spawns.length && !outputRequest && !isEvent
      ? boundTasks(
        activeAll.filter((item: Json) => !item.request_id)
          .map((item: Json) => ({ ref: String(item.task_ref ?? ""), state: String(item.task_state ?? "") })),
        subject,
        options.taskObjects ?? {},
      )
      : [];
    if (bound.length) {
      if (bound.length === 1) {
        return directContinuation(
          ledger, dispatch, options, ruleset, origin, at, proposal,
          bound[0], `这个对象已有活跃 Task：${bound[0]}，直接续接它重新处理`,
          nextRound(), naturalMessage,
        );
      }
      const boundItems = activeAll.filter((item: Json) => !item.request_id && bound.includes(item.task_ref));
      const context = questionContext(dispatch.space, at, subject, input, boundItems);
      request = buildAsk(dispatch, at, input.id ?? null, "system", {
        kind: "question",
        prompt: `这个对象已有活跃 Task：${bound.join("、")}；要续接哪一个重新处理？`.slice(0, 200),
        task_ref: null,
        context_ref: context.ref,
      });
      const asked = { decision: null, request, message: naturalMessage };
      assertValid(request, "urn:collie:decision:v2");
      ledger.appendMany([
        { kind: "context", payload: context.payload },
        { kind: "decision", payload: request },
      ]);
      return asked;
    }
    const target = proposal.supersedes_ref
      ? ledger.factOf("decision", proposal.supersedes_ref)
      : null;
    if (proposal.supersedes_ref && !target) throw new Error(`unknown supersedes_ref: ${proposal.supersedes_ref}`);
    if (target && target.space !== dispatch.space) throw new Error("supersedes_ref must belong to the current space");
    const round = target ? target.occurrence.round + 1 : nextRound();
    const candidate = buildDecision(dispatch, { ...options, origin }, at, input.id ?? null, proposal, round);
    if (spawns.length) {
      const step = nextHops(candidate, { max_hops: ruleset.max_hops });
      if (!step.dispatch) {
        if (outputRequest) throw new Error("hops overflow cannot be combined with a assistant ask");
        request = buildAsk(dispatch, at, input.id ?? null, "system", {
          kind: "question", prompt: step.reason.slice(0, 200), task_ref: null,
        });
        const overflow = { decision: null, request, message: naturalMessage };
        assertValid(request, "urn:collie:decision:v2");
        ledger.append("decision", request);
        return overflow;
      }
      candidate.occurrence = step.decision.occurrence;
    }
    const priorityIndexes = candidate.actions.flatMap((action: Json, index: number) => action.kind === "priority" ? [index] : []);
    const priority = priorityIndexes.length ? checkPriorityChange(ledger.ofObjectKey("decision", candidate.occurrence.object_key), candidate, at, {
      max_changes: ruleset.priority_changes_per_24h,
    }) : null;
    if (priority && !priority.allowed && priorityIndexes.length > 1) {
      throw new Error("multiple priority actions require separate Decisions when approval is required");
    }
    const priorityIndex = priorityIndexes[0] ?? -1;
    const guarded = applyGuard(candidate, ruleset, {
      authoritative: { hops: candidate.occurrence.hops },
      ...(priority && !priority.allowed ? { approval: { action_index: priorityIndex, prompt: priority.reason.slice(0, 200) } } : {}),
    });
    decision = guarded.decision;
    if (guarded.approval && outputRequest) throw new Error("guard Approval Request cannot be combined with a assistant Request");
    if (guarded.approval) request = buildAsk(dispatch, at, input.id ?? null, "system", guarded.approval);
  }
  if (outputRequest) {
    if (typeof outputRequest !== "object" || Array.isArray(outputRequest)) throw new Error("AssistantResult.request must be an object or null");
    if (outputRequest.supersedes_ref) {
      const target = ledger.asks.find((item) => item.id === outputRequest.supersedes_ref);
      if (!target) throw new Error(`unknown supersedes_ref: ${outputRequest.supersedes_ref}`);
      if (target.space !== dispatch.space) throw new Error("ask supersedes_ref must belong to the current space");
    }
    request = buildAsk(dispatch, at, input.id ?? null, options.decided_by === "system" ? "system" : "assistant", outputRequest);
    assertValid(request, "urn:collie:decision:v2");
  }
  validateApproval(request, decision);
  if (decision) assertValid(decision, "urn:collie:decision:v2");
  const result = { decision, request, message: naturalMessage };
  // Both are Decisions: one acts, one asks.
  ledger.appendMany([
    ...(decision ? [{ kind: "decision" as const, payload: decision }] : []),
    ...(request ? [{ kind: "decision" as const, payload: request }] : []),
  ]);
  return result;
}
