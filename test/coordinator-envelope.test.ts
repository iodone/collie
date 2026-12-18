import { describe, expect, test } from "bun:test";
import { validateCoordinatorResult } from "../plugins/agent/coordinator.ts";

const at = "2026-12-18T08:00:00Z";
const space = "sp1";

const decision = (extra: Record<string, unknown> = {}) => ({
  id: "dc_000000001", key: "k", space, origin: "event", input_ref: "in_1",
  decided_by: "coordinator", decided_at: at, why: "because",
  occurrence: { object_key: "o:1", kind: "mr", round: 1, hops: 0 },
  risk: { tags: [], requires_approval: false }, run: { kind: "build", task_ref: null },
  actions: [{ kind: "noop", risk_tags: [] }],
  ...extra,
});

describe("the CoordinatorResult envelope's spelling", () => {
  test("a dismissal written inside the Decision is the envelope's own field", () => {
    const result = validateCoordinatorResult(
      { decision: decision({ dismissed: { reason: "不是工作面" } }), request: null, message: null },
      { space, at },
    );
    expect(result.dismissed).toEqual({ reason: "不是工作面" });
    expect(result.decision?.dismissed).toBeUndefined();
  });

  test("a Request's created_at written on the envelope is dropped", () => {
    const result = validateCoordinatorResult(
      { decision: decision(), request: null, message: null, created_at: at },
      { space, at },
    );
    expect(result.decision?.id).toBe("dc_000000001");
  });

  test("what is not a spelling of the envelope is still refused", () => {
    expect(() => validateCoordinatorResult(
      { decision: decision(), request: null, message: null, verdict: "ok" },
      { space, at },
    )).toThrow(/CoordinatorResult is invalid/);
  });
});
