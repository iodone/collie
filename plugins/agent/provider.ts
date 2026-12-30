// Provider errors: a turn the model's provider cut off, and whether to retry it.
//
// A turn cut off by the provider is no question for the person: Herdr waits and tells the agent to
// carry on after 1, 2, 4 and 8 minutes; only when the fifth try is cut off too (or the error is one
// waiting can't fix) does it need them. Pure: the log's entries are passed in.

import { fit } from "../../kernel/task-status.ts";
import { injectedText } from "../../core/injected.js";

export type Json = Record<string, any>;

export const PROVIDER_WAITS = [1, 2, 4, 8];
const SIGNED_OUT = "Signed out";

const CODE_PASSING: Record<string, string> = {
  server_overloaded: "Provider overloaded", overloaded: "Provider overloaded", overloaded_error: "Provider overloaded",
  model_cap: "Model at capacity", http_connection_failed: "Connection dropped",
  response_stream_connection_failed: "Connection dropped", response_stream_disconnected: "Connection dropped",
  response_too_many_failed_attempts: "Connection dropped", internal_server_error: "Provider server error",
  server_error: "Provider server error",
};
const CODE_LASTING = ["unauthorized", "bad_request", "context_window_exceeded", "usage_limit_exceeded", "sandbox_error",
  "authentication_failed", "billing_error", "invalid_request", "model_not_found", "max_output_tokens"];
const WORDS_AUTH = /\b(?:status|error|HTTP)\b[^\n]{0,12}\b40[13]\b|\b401 Unauthorized\b|please run \/login|login expired|not logged in|oauth token/i;
const WORDS_ALLOWANCE = /usage limit|(?<!rate.)(?<!rate)limit reached|hit your [\w ]*limit|\bquota\b|billing|credit balance|payment/i;
const WORDS_LASTING = /not supported|unsupported|does not exist|may not exist|not found|unknown (?:provider|model)|invalid|context (?:window|length)|flagged|content policy/i;
const WORDS_PASSING: [RegExp, string][] = [
  [/at capacity/i, "Model at capacity"],
  [/rate.?limit|too many requests|\b429\b/i, "Rate limited"],
  [/overloaded|\b529\b/i, "Provider overloaded"],
  [/socket|connection|network|\bE(?:CONN\w+|TIMEDOUT|AI_AGAIN|PIPE)\b|timed? ?out|fetch failed|stream (?:ended|closed|disconnected|error)|disconnect/i, "Connection dropped"],
  [/\b(?:API error|status|HTTP)\b[^\n]{0,12}\b5\d\d\b|internal server error|bad gateway|service unavailable|upstream|server error|you can retry your request|try again later/i, "Provider server error"],
];

/** {passing, reason}: whether it passes by itself, and in a few words for a status line. */
export function providerError(words: unknown, code: unknown = "", status: unknown = 0): { passing: boolean; reason: string } {
  const c = String(code ?? "").toLowerCase();
  const text = String(words ?? "");
  const status_ = typeof status === "number" ? status : 0;
  const told = WORDS_PASSING.find(([pattern]) => pattern.test(text))?.[1] ?? null;
  if (["unauthorized", "authentication_failed"].includes(c) || [401, 403].includes(status_) || WORDS_AUTH.test(text)) {
    return { passing: false, reason: SIGNED_OUT };
  }
  if (["usage_limit_exceeded", "billing_error"].includes(c) || WORDS_ALLOWANCE.test(text)) {
    const when = /\bresets (?:at )?([^\n·.,;()]{1,24})|try again (?:at|after) ([^\n.,;()]{1,24})/i.exec(text);
    const at = (when?.[1] ?? when?.[2] ?? "").trim();
    return { passing: false, reason: fit(at ? `Out of allowance until ${at}` : "Out of allowance") };
  }
  if (CODE_LASTING.includes(c) || (status_ >= 400 && status_ < 500 && ![408, 429].includes(status_)) || WORDS_LASTING.test(text)) {
    const full = c === "context_window_exceeded" || /context (?:window|length)|too long/i.test(text);
    const model = c === "model_not_found" || /model/i.test(text);
    return { passing: false, reason: full ? "Context window full" : model ? "Model not available" : "Provider refused it" };
  }
  if (c in CODE_PASSING) return { passing: true, reason: told ?? CODE_PASSING[c] };
  if (status_ === 429 || c === "rate_limit") return { passing: true, reason: "Rate limited" };
  if (status_ === 408 || status_ >= 500) {
    return { passing: true, reason: told ?? (status_ === 529 ? "Provider overloaded" : "Provider server error") };
  }
  return told ? { passing: true, reason: told } : { passing: false, reason: "Provider error" };
}

/** Herdr's carry-on message; its words also mark it in the log, so a cut after it counts as
 *  another try. */
export const NUDGE = "Your last turn was cut off by the model's provider ({}). "
  + "Carry on where you left off within your existing authorization.";
export const NUDGE_MARK = "cut off by the model's provider";

/** An assistant line's words (Claude Code's, Codex's response item, or omp/pi's message), or null. */
export function said(entry: Json): string | null {
  let message: Json | null = null;
  if (entry.type === "assistant" && !entry.isSidechain && !entry.isApiErrorMessage) message = entry.message ?? null;
  if (entry.type === "response_item" && entry.payload?.role === "assistant") message = entry.payload;
  if (entry.type === "message" && entry.message?.role === "assistant") message = entry.message;
  if (message === null) return null;
  const parts = (message.content ?? []).filter((part: Json) => part && typeof part === "object" && ["text", "output_text"].includes(part.type))
    .map((part: Json) => part.text);
  return parts.filter(Boolean).join("\n").trim();
}

/** A line that is someone writing to the agent (not a tool's result): its words, else null. */
export function fromPerson(entry: Json): string | null {
  let text: string | null = null;
  let injected = false;
  if ((entry.type === "user" && !entry.isSidechain) || (entry.type === "message" && entry.message?.role === "user")) {
    const content = entry.message?.content;
    if (typeof content === "string") text = content;
    else if (Array.isArray(content) && !content.some((part: Json) => part && typeof part === "object" && part.type === "tool_result")) {
      text = content.filter((part: Json) => part && typeof part === "object" && part.type === "text").map((part: Json) => part.text ?? "").join("\n");
    }
    injected = entry.type === "message";
  } else if (entry.type === "event_msg" && entry.payload?.type === "user_message") {
    text = String(entry.payload.message ?? "");
  }
  return text === null || (injected && injectedText(text)) ? null : text;
}

const stampMs = (stamp: unknown): number | null => {
  const parsed = Date.parse(String(stamp ?? "").replace("Z", "+00:00"));
  return Number.isNaN(parsed) ? null : parsed;
};

/** The provider error the agent's log ends on, or null: {id, text, code, status, tries, at}, where
 *  tries counts the cut turns since someone last wrote to it (Herdr's carry-on messages don't
 *  count: anything else written starts the count again). */
export function providerCut(entries: Json[]): Json | null {
  let cut: Json | null = null;
  let tries = 0;
  for (const entry of entries) {
    const payload = entry.payload ?? {};
    if (entry.type === "assistant" && !entry.isSidechain) {
      if (entry.isApiErrorMessage) {
        const content = entry.message?.content ?? [];
        const text = Array.isArray(content)
          ? content.filter((part: Json) => part && typeof part === "object").map((part: Json) => part.text ?? "").join("\n")
          : String(content);
        tries += 1;
        cut = {
          id: entry.uuid || entry.timestamp || String(tries), text, ts: entry.timestamp,
          code: typeof entry.error === "string" ? entry.error : "",
          status: typeof entry.apiErrorStatus === "number" ? entry.apiErrorStatus : 0,
        };
      } else {
        cut = null;
      }
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      const msg = entry.message;
      if (msg.stopReason === "error") {
        tries += 1;
        cut = {
          id: entry.id || entry.timestamp || String(tries), text: String(msg.errorMessage ?? ""), ts: entry.timestamp,
          code: typeof msg.errorType === "string" ? msg.errorType : "",
          status: typeof msg.errorStatus === "number" ? msg.errorStatus : 0,
        };
      } else {
        cut = null;
      }
    } else if (entry.type === "event_msg" && payload.type === "task_started") {
      cut = null;
    } else if (entry.type === "event_msg" && ["task_complete", "turn_aborted"].includes(payload.type) && payload.error && typeof payload.error === "object") {
      tries += 1;
      cut = {
        id: `codex-${payload.turn_id || entry.timestamp}`, text: String(payload.error.message ?? ""), ts: entry.timestamp,
        code: typeof payload.error.codex_error_info === "string" ? payload.error.codex_error_info : "", status: 0,
      };
    } else if (entry.type === "response_item" && payload.role === "assistant") {
      cut = null;
    } else {
      const words = fromPerson(entry);
      if (words !== null) {
        cut = null;
        if (!words.includes(NUDGE_MARK)) tries = 0;
      }
    }
  }
  if (!cut) return null;
  const { ts, ...rest } = cut;
  return { ...rest, tries: Math.max(1, tries), at: stampMs(ts) };
}
