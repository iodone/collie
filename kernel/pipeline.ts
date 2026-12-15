import { checkEventAcceptable } from "../protocol/invariants.mjs";
import { identityProblem } from "./message-shape.ts";
import type { Dispatch, Ingested } from "./ingress.ts";

type Json = Record<string, any>;

/** What Ingress answers with. The pipeline owns the order; Ingress owns the lane state. */
export type Ingest = (message: Json) => Ingested;

/** A source's own declaration of what it wants and what it refuses. */
export type RelevanceRules = {
  include?: { labels?: string[]; authors?: string[]; assignees?: string[]; draft?: boolean; bot?: boolean };
  exclude?: { labels?: string[]; authors?: string[]; assignees?: string[]; draft?: boolean; bot?: boolean };
};

export type JudgeOptions = {
  rules?: RelevanceRules;
};

export type Verdict =
  | { stage: "validate"; verdict: "refused"; reasons: string[] }
  | { stage: "relevance"; verdict: "dismissed"; message: Json; reason: string; laneKey: string; opened: boolean }
  | { stage: "lane"; verdict: "duplicate"; message: Json; drift?: { digest: string; previous_digest: string } }
  | { stage: "lane"; verdict: "merged"; message: Json }
  | { stage: "lane"; verdict: "recorded"; message: Json; dispatch: Dispatch }
  | { stage: "attribute"; verdict: "ask"; message: Json; dispatch: Dispatch; candidates: string[] }
  | { stage: "coordinate"; verdict: "judge"; message: Json; dispatch: Dispatch };

/**
 * More than one candidate Space is never resolved by taking the first. No adapter produces more
 * than one today — a poll names the one its source maps, intake de-duplicates, and the HTTP
 * ingress refuses a candidate that is not the app's own Space — so this branch is the guard that
 * keeps the rule true, not a path in use.
 */
export function needsSpaceChoice(message: Json): boolean {
  return (message?.space_candidates?.length ?? 0) > 1;
}

const names = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
const isBot = (author: unknown): boolean => typeof author === "string" && /\[bot\]|^bot-|[-_]bot$|^dependabot|^renovate/i.test(author);

/**
 * Why a rule set refuses this Message, or null when nothing in it applies. A rule only fires on a
 * fact the Message actually carries: `null` means the source cannot know it, and a fact nobody
 * reported is never read as a mismatch.
 */
export function relevanceRefusal(message: Json, rules: RelevanceRules | undefined): string | null {
  if (!rules) return null;
  const labels = names(message.labels);
  const author = typeof message.author === "string" ? message.author : null;
  const assignees = names(message.assignees);
  const hits = (rule: NonNullable<RelevanceRules["include"]>): string | null => {
    if (rule.labels?.length && rule.labels.some((label) => labels.includes(label))) {
      return `label ${rule.labels.find((label) => labels.includes(label))}`;
    }
    if (rule.authors?.length && author !== null && rule.authors.includes(author)) return `author ${author}`;
    if (rule.assignees?.length && rule.assignees.some((person) => assignees.includes(person))) {
      return `assignee ${rule.assignees.find((person) => assignees.includes(person))}`;
    }
    if (rule.draft !== undefined && message.draft !== null && message.draft !== undefined && message.draft === rule.draft) {
      return `draft=${String(rule.draft)}`;
    }
    if (rule.bot !== undefined && author !== null && isBot(author) === rule.bot) return `bot=${String(rule.bot)}`;
    return null;
  };
  const excluded = rules.exclude ? hits(rules.exclude) : null;
  if (excluded) return `source excludes ${excluded}`;
  if (rules.include) {
    const declared = (["labels", "authors", "assignees", "draft", "bot"] as const).some((key) => rules.include![key] !== undefined);
    if (declared && !hits(rules.include)) return "source includes none of what this Message carries";
  }
  return null;
}

/**
 * The one judgment order every source goes through: validate, lane, relevance, attribute,
 * coordinate. It reads the internal Message and never the adapter that produced it, and it
 * returns a verdict — the service turns a verdict into ledger facts, notifications and execution.
 *
 * The lane comes before relevance on purpose: identity and occurrences stay consistent for every
 * Message a source reports, including one its own rules refuse. A refused Message is still an
 * Event in the ledger; what it never gets is a Case.
 */
export function judge(message: Json, ingest: Ingest, options: JudgeOptions = {}): Verdict {
  const identity = identityProblem(message);
  if (identity) return { stage: "validate", verdict: "refused", reasons: [identity] };
  const acceptable = checkEventAcceptable(message);
  if (!acceptable.ok) return { stage: "validate", verdict: "refused", reasons: acceptable.reasons };

  const ingested = ingest(message);
  if (ingested.status === "duplicate") {
    return { stage: "lane", verdict: "duplicate", message: ingested.event, ...(ingested.drift ? { drift: ingested.drift } : {}) };
  }
  // A lane that is open, or cooling down, coalesces this update: the source's rules are applied to
  // the one re-judgment the lane owes, not to every update that arrived meanwhile.
  if (ingested.status === "merged") return { stage: "lane", verdict: "merged", message: ingested.event };
  const refusal = relevanceRefusal(message, options.rules);
  if (refusal) {
    return {
      stage: "relevance",
      verdict: "dismissed",
      message: ingested.event,
      reason: refusal,
      laneKey: ingested.event.merge.lane_key,
      // Only a lane this Message opened is closed by the dismissal; one that was already open
      // belongs to a judgment in flight.
      opened: ingested.status === "accepted",
    };
  }
  const dispatch = ingested.dispatches[0];
  if (!dispatch) throw new Error("ingest accepted a message without a dispatch");
  if (dispatch.kind === "record_only") return { stage: "lane", verdict: "recorded", message: dispatch.message, dispatch };
  if (needsSpaceChoice(message)) {
    return { stage: "attribute", verdict: "ask", message: dispatch.message, dispatch, candidates: message.space_candidates };
  }
  return { stage: "coordinate", verdict: "judge", message: dispatch.message, dispatch };
}
