import { describe, expect, test } from "bun:test";
import { subagentsOf } from "../mods/collie-chat/core/chat-view.js";

describe("role agent activity age", () => {
  test("a live role agent reports time since its last status, not terminal creation", () => {
    const now = Date.parse("2026-11-19T14:51:00Z");
    const created = now - 20 * 60 * 60 * 1000;
    const status = now - 5 * 60 * 1000;
    const [roleAgent] = subagentsOf([
      {
        address: "t9t", parent: "t9s", state: "live",
        labels: { "herdr.role": "reviewer" },
        created_ms: created, status_ms: status,
        status: { state: "done" },
      },
    ], "t9s", now);
    expect(roleAgent.at).toBe(created);
    expect(roleAgent.since).toBe(status);
  });
});
