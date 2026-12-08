import { describe, expect, test } from "bun:test";
import { vendorPresent } from "./vendor.ts";
import { spawnSync } from "node:child_process";
import { fromPerson, NUDGE, NUDGE_MARK, providerCut, providerError, said } from "../plugins/agent/provider.ts";

// The judgements that decide whether a cut-off turn is retried or needs the person: this test runs
// the vendored command on fixed inputs (test/vendor-provider.py) and compares the port with it.
// The vendored command's answer for fixed inputs, where it can be run: without it these
// comparisons are skipped (npm run test:baseline runs them).
const vendor = vendorPresent ? JSON.parse(spawnSync("python3", [new URL("./vendor-provider.py", import.meta.url).pathname], {
  cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
}).stdout) : {};

describe.skipIf(!vendorPresent)("provider errors", () => {
  test("every judgement is the vendored command's", () => {
    for (const row of vendor.errors) {
      expect({ ...providerError(row.words, row.code, row.status), words: row.words, code: row.code, status: row.status })
        .toEqual({ passing: row.passing, reason: row.reason, words: row.words, code: row.code, status: row.status });
    }
  });

  test("a cut-off turn is counted since someone last wrote, and a nudge does not count", () => {
    const entries = [
      { type: "user", message: { content: "do the thing" } },
      { type: "assistant", isApiErrorMessage: true, uuid: "u1", timestamp: "2026-12-01T10:00:00.000Z", message: { content: [{ text: "API error 529" }] }, error: "server_overloaded", apiErrorStatus: 529 },
      { type: "user", message: { content: `Your last turn was cut off by the model's provider (x). Carry on` } },
      { type: "assistant", isApiErrorMessage: true, uuid: "u2", timestamp: "2026-12-01T10:05:00.000Z", message: { content: [{ text: "API error 529" }] }, error: "server_overloaded", apiErrorStatus: 529 },
      { type: "assistant", message: { content: [{ type: "text", text: "working" }] } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", error: { message: "stream disconnected", codex_error_info: "response_stream_disconnected" } } },
    ];
    expect(providerCut(entries)).toEqual(vendor.cut);
    // The person wrote in between: the count starts again.
    const afterPerson = [entries[0], entries[1], { type: "user", message: { content: "are you there?" } }, ...entries.slice(2)];
    expect(providerCut(afterPerson)).toEqual(vendor.cut_after_person);
    expect(providerCut([])).toBeNull();
  });

  test("what someone wrote, and what an agent said, are told apart", () => {
    expect(fromPerson({ type: "user", message: { content: "hello" } })).toBe("hello");
    expect(fromPerson({ type: "user", message: { content: [{ type: "tool_result", content: "x" }] } })).toBeNull();
    expect(fromPerson({ type: "event_msg", payload: { type: "user_message", message: "hi" } })).toBe("hi");
    expect(fromPerson({ type: "assistant", message: { content: [{ type: "text", text: "x" }] } })).toBeNull();
    expect(said({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } })).toBe("done");
    expect(said({ type: "response_item", payload: { role: "assistant", content: [{ type: "output_text", text: "ok" }] } })).toBe("ok");
    expect(said({ type: "user", message: { content: "x" } })).toBeNull();
  });

  test("the carry-on message names the reason and marks itself in the log", () => {
    expect(NUDGE).toContain("{}");
    expect(NUDGE).toContain(NUDGE_MARK);
  });
});
