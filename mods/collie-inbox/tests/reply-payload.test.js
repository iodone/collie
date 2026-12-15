import { describe, expect, test } from "bun:test";
import { replyPayload } from "../core/reply-payload.js";

const work = { id: "SD-3", space: "sp1", task_ref: "SD-3", request_id: null };
const receipt = { id: "rc_1", task: { id: "SD-3" } };

describe("what an Inbox answer sends to /reply", () => {
  test("every option reply carries a string message, never none", () => {
    for (const option of ["accept", "archive", "drop", "later", "rework"]) {
      const payload = replyPayload({ work, target: null, receipt, option, message: "" });
      expect(payload.option).toBe(option);
      // The service refuses a Reply whose message is not a string.
      expect(typeof payload.message).toBe("string");
      expect(payload.message).toBe("");
    }
  });

  test("a freeform reply carries the words", () => {
    const payload = replyPayload({ work, target: null, receipt, message: "再看一下权限" });
    expect(payload.message).toBe("再看一下权限");
    expect(payload).not.toHaveProperty("option");
  });

  test("the refs come from the work, then the target, then the receipt", () => {
    expect(replyPayload({ work, target: null, receipt, option: "accept" }))
      .toMatchObject({ space: "sp1", task_ref: "SD-3", receipt_ref: "rc_1", option: "accept", message: "" });
    expect(replyPayload({ work: { space: "sp1" }, target: { ref: "T-1" }, receipt: null, option: "archive" }))
      .toMatchObject({ task_ref: "T-1", option: "archive", message: "" });
    expect(replyPayload({ work: { space: "sp1", request_id: "req_1" }, target: null, receipt: null, message: "答" }))
      .toMatchObject({ request_id: "req_1", message: "答" });
    expect(replyPayload({ work: { space: "sp1" }, target: null, receipt, message: "答" }))
      .toMatchObject({ task_ref: "SD-3", receipt_ref: "rc_1" });
  });
});
