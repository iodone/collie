import { describe, expect, test } from "bun:test";
import { roleName, terminalRoleName, taskAgentName } from "../core/role-names.js";
import { senderName, selfName, fromName, sentTo } from "../mods/collie-chat/core/chat-view.js";

describe("public role names", () => {
  test("names task workers and roles consistently", () => {
    expect(roleName("driver", "COLL-4")).toBe("Driver@COLL-4");
    expect(roleName("reviewer", "COLL-4")).toBe("Reviewer@COLL-4");
    expect(roleName("verifier", "COLL-4")).toBe("Verifier@COLL-4");
    expect(roleName("helper", "COLL-4")).toBe("Worker@COLL-4");
    expect(roleName("worker", "COLL-4")).toBe("Worker@COLL-4");
    expect(terminalRoleName({ name: "reviewer-coll-4", labels: { "herdr.role": "reviewer" } })).toBe("Reviewer@COLL-4");
    expect(taskAgentName({ name: "mier-39-olap-miergo-190", labels: {} })).toBe("Driver@MIER-39");
    expect(taskAgentName({ name: "mier-39-olap-miergo-190", labels: { "herdr.role": "worker" } })).toBe("Driver@MIER-39");
    expect(taskAgentName({ name: "mier-39-olap-miergo-190", labels: { "herdr.role": "reviewer" } })).toBe("Reviewer@MIER-39");
  });

  test("uses Coordinator and role names in all message directions", () => {
    const coordinator = { address: "t1", labels: { "herdr.role": "coordinator" } };
    const driver = { address: "t2", name: "driver-coll-4", labels: {} };
    const find = (address) => [coordinator, driver].find((item) => item.address === address);
    expect(senderName("t1", null, { find })).toBe("Coordinator");
    expect(senderName("t2", null, { find })).toBe("Driver@COLL-4");
    expect(selfName({ coordinator: true })).toBe("Coordinator");
    expect(selfName({ task: "COLL-4" })).toBe("Driver@COLL-4");
    expect(fromName({ coordinator: { space: "Home" } })).toBe("Coordinator · Home");
    expect(sentTo({ how: "assistant", to: "Home" })).toBe("Coordinator · Home");
    expect(sentTo({ how: "assistant", to: "t1" }, (address) => senderName(address, null, { find }))).toBe("Coordinator");
  });
});
