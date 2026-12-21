import { describe, expect, test } from "bun:test";
import { roleName, terminalRoleName, taskAgentName } from "../core/role-names.js";
import { senderName, selfName, fromName, sentTo } from "../mods/collie-chat/core/chat-view.js";

describe("public role names", () => {
  test("names task roles consistently; a sub-agent with no role is a Helper", () => {
    expect(roleName("driver", "COLL-4")).toBe("Driver@COLL-4");
    expect(roleName("reviewer", "COLL-4")).toBe("Reviewer@COLL-4");
    expect(roleName("verifier", "COLL-4")).toBe("Verifier@COLL-4");
    // No role of its own, or the generic one: Helper. "Worker" is not a name this UI shows.
    expect(roleName("helper", "COLL-4")).toBe("Helper@COLL-4");
    expect(roleName("worker", "COLL-4")).toBe("Helper@COLL-4");
    expect(terminalRoleName({ name: "reviewer-coll-4", labels: { "herdr.role": "reviewer" } })).toBe("Reviewer@COLL-4");
    expect(taskAgentName({ name: "mier-39-olap-miergo-190", labels: {} })).toBe("Driver@MIER-39");
    expect(taskAgentName({ name: "mier-39-olap-miergo-190", labels: { "herdr.role": "worker" } })).toBe("Driver@MIER-39");
    expect(taskAgentName({ name: "mier-39-olap-miergo-190", labels: { "herdr.role": "reviewer" } })).toBe("Reviewer@MIER-39");
    // Launched from another of the Task's own terminals: a Helper, not a second driver.
    expect(taskAgentName(
      { address: "t2", parent: "t1", name: "mier-39-helper", labels: { "herdr.task": "miergo#39" } },
      [{ address: "t1", labels: { "herdr.task": "miergo#39" } }],
    )).toBe("Helper@MIER-39");
  });

  test("uses Assistant and role names in all message directions", () => {
    const assistant = { address: "t1", labels: { "herdr.role": "assistant" } };
    const driver = { address: "t2", name: "driver-coll-4", labels: {} };
    const find = (address) => [assistant, driver].find((item) => item.address === address);
    expect(senderName("t1", null, { find })).toBe("Assistant");
    expect(senderName("t2", null, { find })).toBe("Driver@COLL-4");
    expect(selfName({ assistant: true })).toBe("Assistant");
    expect(selfName({ task: "COLL-4" })).toBe("Driver@COLL-4");
    expect(fromName({ assistant: { space: "Home" } })).toBe("Assistant · Home");
    expect(sentTo({ how: "assistant", to: "Home" })).toBe("Assistant · Home");
    expect(sentTo({ how: "assistant", to: "t1" }, (address) => senderName(address, null, { find }))).toBe("Assistant");
  });
});
