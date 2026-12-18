// What the queue projection and the lane binding derive from the Ledger and the Ingress.
// Pure: every input is passed in, so these run without a service, a clock or a filesystem.

import type { Ingress } from "./ingress.ts";
import type { Ledger } from "./ledger.ts";
import { askOf } from "../protocol/invariants.mjs";

type Json = Record<string, any>;

/** Where a fact came from: its first Case's message, never rewritten by later facts. */
export function originInfo(ledger: Ledger, fact: Json): Json | null {
  const input = fact.input_ref ? ledger.factOf("input", fact.input_ref) : null;
  if (!input) return null;
  const human = input.source === "human";
  return {
    kind: human ? "human" : fact.origin ?? "event",
    source: human ? "chat" : input.source ?? "event",
    title: input.title ?? null,
    received_at: input.received_at ?? null,
    occurrences: input.merge?.occurrences ?? 1,
  };
}

/** The queue document: the Tasks the service knows, the Decisions that still mean something, and the asks still waiting for a person. */
export function queueFacts(input: { ledger: Ledger; tasks: Iterable<Json>; at: string }): Json {
  const { ledger, at } = input;
  const requests = ledger.pendingAsks(at);
  const every = ledger.decisions;
  const superseded = new Set(every.map((decision) => decision.supersedes_ref).filter(Boolean));
  const approvalDecisions = new Set(requests.map((ask) => askOf(ask)?.action_ref?.split(":")[0]).filter(Boolean));
  const decisions = every
    .filter((decision) => !superseded.has(decision.id) && (decision.run?.task_ref || approvalDecisions.has(decision.id))
      && !(decision.actions.length && decision.actions.every((action: Json) => action.kind === "noop")))
    .map((decision) => ({ ...decision, origin_info: originInfo(ledger, decision) }));
  return {
    tasks: [...input.tasks].map((task) => structuredClone(task)),
    decisions,
    // The inbox answers in the words its readers already use; the fact behind it is an ask Decision.
    requests: requests.map((ask) => {
      const question = askOf(ask)!;
      return {
        request_id: ask.id,
        space: ask.space,
        kind: question.kind,
        prompt: question.prompt,
        context_ref: question.context_ref,
        task_ref: question.task_ref,
        receipt_ref: question.receipt_ref,
        action_ref: question.action_ref,
        supersedes_ref: ask.supersedes_ref ?? null,
        created_by: ask.decided_by,
        created_at: ask.decided_at,
        input_ref: ask.input_ref,
        origin_info: originInfo(ledger, ask),
      };
    }),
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
