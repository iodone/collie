import { describe, expect, test } from "bun:test";
import { replyInput } from "../service/reply-input.ts";
import { replyPayload } from "../mods/collie-inbox/core/reply-payload.js";

// The Inbox's payload and the service's Reply contract, checked against each other. Each side
// used to be tested only with a payload the other side never sends, which is how the Inbox's
// option buttons lost `message` without a single test noticing.
const work = { id: "SD-3", space: "sp1", task_ref: "SD-3", request_id: null };
const receipt = { id: "rc_1", task: { id: "SD-3" } };
const sent = (option: string) => ({
  turn_id: `turn-${option}`,
  ...replyPayload({ work, target: null, receipt, option, message: "" }),
});

describe("the Inbox's payload satisfies the service's Reply contract", () => {
  test("every option button's payload is accepted", () => {
    for (const option of ["accept", "archive", "drop", "rework"]) {
      expect(() => replyInput(sent(option))).not.toThrow();
    }
  });

  test("Later carries its Request and its snooze", () => {
    const payload = {
      turn_id: "turn-later",
      ...replyPayload({ work: { ...work, request_id: "req_1" }, target: null, receipt: null, option: "later" }),
      snooze_until: "2026-12-16T00:00:00Z",
    };
    expect(() => replyInput(payload)).not.toThrow();
    const { snooze_until: _dropped, ...withoutSnooze } = payload;
    expect(() => replyInput(withoutSnooze)).toThrow(/later requires/);
  });

  test("a freeform reply is accepted", () => {
    const payload = { turn_id: "turn-free", ...replyPayload({ work, target: null, receipt, message: "再看一下" }) };
    expect(() => replyInput(payload)).not.toThrow();
    expect(replyInput(payload).message).toBe("再看一下");
  });

  test("an absent message is the CLI's empty string", () => {
    expect(replyInput({ turn_id: "t" }).message).toBe("");
  });

  test("the contract still refuses what it must", () => {
    expect(() => replyInput({ message: "x" })).toThrow(/turn_id/);
    expect(() => replyInput({ turn_id: "t", message: 7 })).toThrow(/message must be a string/);
    expect(() => replyInput({ turn_id: "t", snooze_until: "not a date" })).toThrow(/invalid snooze_until/);
  });
});
