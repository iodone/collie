// What the queue projection derives from the Ledger.
// Pure: every input is passed in, so these run without a service, a clock or a filesystem.

import type { Ledger } from "./ledger.ts";
import { askOf, isFinalReply, mootAsk } from "../protocol/invariants.mjs";

type Json = Record<string, any>;

/** Where a fact came from, from the input it judged: never rewritten by later facts. */
export function originInfoOf(input: Json | null, fact: Json): Json | null {
  if (!input) return null;
  const human = input.source === "human";
  return {
    kind: human ? "human" : fact.origin ?? "event",
    source: human ? "chat" : input.source ?? "event",
    title: input.title ?? null,
    received_at: input.received_at ?? null,
  };
}

/** Where a fact came from, read from the history. */
export function originInfo(ledger: Ledger, fact: Json): Json | null {
  return originInfoOf(fact.input_ref ? ledger.factOf("input", fact.input_ref) : null, fact);
}

/** The queue document: the Tasks the service knows, the Decisions that still mean something, and the asks still waiting for a person. */
export function queueFacts(input: {
  ledger: Ledger; tasks: Iterable<Json>; at: string; taskObjects?: Record<string, Json>;
}): Json {
  const { ledger, at, taskObjects } = input;
  const taskList = [...input.tasks];
  const replies = ledger.withReply("input");
  const requests = ledger.pendingAsks(at, { tasks: taskList, taskObjects: taskObjects ?? {} });
  const superseded = new Set(ledger.superseding("decision"));
  const asked = new Set(requests.map((ask) => ask.id));
  // The history is read once for every ask that looks at its object, never once per ask.
  let facts: { inputs: Json[]; deliveries: Json[]; decisions: Json[] } | null = null;
  const factsOf = () => (facts ??= {
    inputs: ledger.inputs, deliveries: ledger.deliveries, decisions: ledger.decisions,
  });
  // An ask whose subject ended is moot: not pending, not answered, and replaced only by history.
  // A final reply settles an ask only while it was pending; after the subject already ended it is
  // history, and the ask stays moot.
  const moot = ledger.asks.filter((ask) => {
    if (asked.has(ask.id) || superseded.has(ask.id)) return false;
    const question = askOf(ask);
    const finals = replies.filter((message) => message.source === "human"
      && message.reply?.request_id === ask.id && isFinalReply(message));
    const context = ledger.contextOf(question?.context_ref);
    const loaded = factsOf();
    const options = {
      tasks: taskList,
      inputs: loaded.inputs,
      deliveries: loaded.deliveries,
      decisions: loaded.decisions,
      replies,
      context,
      taskObjects: taskObjects ?? {},
    };
    // The cutoff is the first final reply that arrived while the ask was still open; a reply that
    // arrived after it was already moot is history and never settles it.
    const before = finals.find((message) => {
      const at = String(message.received_at ?? "");
      return at && !mootAsk(ask, { ...options, before: at });
    })?.received_at;
    return mootAsk(ask, { ...options, ...(before ? { before } : {}) });
  });
  const approvalIds = requests.map((ask) => askOf(ask)?.action_ref?.split(":")[0]).filter((id): id is string => Boolean(id));
  // What still means something is the Decisions that bound a Task and the ones a pending approval
  // names. The history answers that with a query, so this projection never reads a whole kind.
  const kept = ledger.taskBoundOr("decision", approvalIds)
    .filter((decision) => !superseded.has(decision.id)
      && !(decision.actions.length && decision.actions.every((action: Json) => action.kind === "noop")));
  // Where each kept fact came from: one read for all of them, not one per fact.
  const inputs = new Map(ledger.allOf("input", [...new Set([...kept, ...requests, ...moot].map((fact) => fact.input_ref).filter(Boolean))])
    .map((entry) => [entry.id, entry]));
  const decisions = kept.map((decision) => ({ ...decision, origin_info: originInfoOf(inputs.get(decision.input_ref) ?? null, decision) }));
  const currentState = (ref: string) => taskList.find((task) => task?.ref === ref)?.state ?? null;
  const projectRequest = (ask: Json, status: "pending" | "moot") => {
    const question = askOf(ask)!;
    const context = ledger.contextOf(question.context_ref);
    const refs = new Set<string>();
    for (const candidate of Array.isArray(context?.candidates) ? context.candidates : []) {
      if (typeof candidate?.task_ref === "string" && candidate.task_ref) refs.add(candidate.task_ref);
    }
    if (typeof question.task_ref === "string" && question.task_ref) refs.add(question.task_ref);
    return {
      request_id: ask.id,
      space: ask.space,
      kind: question.kind,
      prompt: question.prompt,
      context_ref: question.context_ref,
      context,
      // What each candidate's Task is now: render derives choices from the immutable payload and
      // drops a candidate whose Task has already ended.
      candidate_states: Object.fromEntries([...refs].map((ref) => [ref, currentState(ref)])),
      task_ref: question.task_ref,
      receipt_ref: question.receipt_ref,
      action_ref: question.action_ref,
      supersedes_ref: ask.supersedes_ref ?? null,
      status,
      created_by: ask.decided_by,
      created_at: ask.decided_at,
      input_ref: ask.input_ref,
      origin_info: originInfoOf(inputs.get(ask.input_ref) ?? null, ask),
    };
  };
  return {
    tasks: taskList.map((task) => structuredClone(task)),
    decisions,
    // The inbox answers in the words its readers already use; the fact behind it is an ask Decision.
    requests: requests.map((ask) => projectRequest(ask, "pending")),
    moot_requests: moot.map((ask) => projectRequest(ask, "moot")),
  };
}
