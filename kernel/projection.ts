// What the queue projection and the lane binding derive from the Ledger and the Ingress.
// Pure: every input is passed in, so these run without a service, a clock or a filesystem.

import type { Ingress } from "./ingress.ts";
import type { Ledger } from "./ledger.ts";

type Json = Record<string, any>;

/** Where a fact came from: its first Case's message, never rewritten by later facts. */
export function originInfo(ledger: Ledger, fact: Json): Json | null {
  const sourceCase = fact.case_ref ? ledger.factOf("case", fact.case_ref) : null;
  const message = sourceCase?.message;
  if (!message) return null;
  return {
    kind: sourceCase.origin ?? fact.origin ?? "event",
    source: sourceCase.origin === "human" ? "chat" : message.source ?? "event",
    title: message.title ?? null,
    received_at: message.received_at ?? null,
    occurrences: message.occurrences ?? 1,
  };
}

/** The queue document: the Tasks the service knows, the Decisions that still mean something, and pending Requests. */
export function queueFacts(input: { ledger: Ledger; tasks: Iterable<Json>; at: string }): Json {
  const { ledger, at } = input;
  const requests = ledger.pendingRequests(at);
  const every = ledger.decisions;
  const superseded = new Set(every.map((decision) => decision.supersedes_ref).filter(Boolean));
  const approvalDecisions = new Set(requests.map((request) => request.action_ref?.split(":")[0]).filter(Boolean));
  const decisions = every
    .filter((decision) => !superseded.has(decision.id) && (decision.run?.task_ref || approvalDecisions.has(decision.id))
      && !(decision.actions.length && decision.actions.every((action: Json) => action.kind === "noop")))
    .map((decision) => ({ ...decision, origin_info: originInfo(ledger, decision) }));
  return {
    tasks: [...input.tasks].map((task) => structuredClone(task)),
    decisions,
    requests: requests.map((request) => ({ ...request, origin_info: originInfo(ledger, request) })),
  };
}

/** Binds a Decision to the lane it continues: the one it supersedes, else the one its Task already has. */
export function bindLane(input: { ingress: Ingress; ledger: Ledger; decision: Json; fallback?: string }): void {
  const { ingress, ledger, decision, fallback } = input;
  let laneKey = decision.supersedes_ref ? ingress.laneForDecision(decision.supersedes_ref) : null;
  if (!laneKey && decision.run?.task_ref) {
    for (const candidate of [...ledger.ofTask("decision", decision.run.task_ref)].reverse()) {
      if (candidate.id !== decision.id && candidate.run?.task_ref === decision.run.task_ref) {
        laneKey = ingress.laneForDecision(candidate.id);
        if (laneKey) break;
      }
    }
  }
  laneKey ??= fallback ?? null;
  if (laneKey) {
    try { ingress.bindDecision(laneKey, decision.id); }
    catch (error) {
      if (laneKey !== fallback || !(error instanceof Error) || !error.message.includes("unknown lane")) throw error;
    }
  }
}
