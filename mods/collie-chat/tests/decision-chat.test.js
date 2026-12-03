import { describe, expect, test } from "bun:test";
import { suggestionReply } from "../core/decision-card.js";
import { replyReference } from "../core/decision-reply.js";

describe("render-time Suggestion replies", () => {
  const work = {
    id: "COLL-1",
    task_ref: "COLL-1",
    request_id: "req_1",
    request: { request_id: "req_1", receipt_ref: null },
    receipt: { id: "rc_1" },
  };

  test("a Suggestion creates a human draft with Task, Request and Receipt refs", () => {
    const suggestion = { option: "reply", label: "Continue", message: "Continue with the result", description: "Keep this scope" };
    const draft = suggestionReply(work, suggestion);
    expect(draft).toContain("Task：@COLL-1");
    expect(draft).toContain("Request：req_1");
    expect(draft).toContain("Receipt：rc_1");
    expect(draft).toContain("Continue with the result");
    expect(draft).toContain("Keep this scope");
    expect(draft).not.toContain("--option");
  });

  test("freeform Reply remains available without a Suggestion", () => {
    expect(suggestionReply(work)).toBe("Task：@COLL-1\nRequest：req_1\nReceipt：rc_1\n\n");
  });

  test("a standalone Question needs no Task or historical metadata reference", () => {
    const question = { id: "req_scope", request_id: "req_scope", request: { request_id: "req_scope" } };
    expect(replyReference(question, { turn: "turn-1" })).toBe("Request：req_scope\nTurn：turn-1");
  });

  test("Task-only work can reference its latest Receipt and fresh Turn", () => {
    const ready = { id: "COLL-1", task_ref: "COLL-1", receipt: { id: "rc_1" } };
    expect(replyReference(ready, { turn: "turn-2" })).toBe("Task：@COLL-1\nReceipt：rc_1\nTurn：turn-2");
  });
});
