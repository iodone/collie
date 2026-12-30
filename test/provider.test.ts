import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatTail } from "../plugins/agent/log.ts";
import { fromPerson, NUDGE, NUDGE_MARK, providerCut, providerError, said } from "../plugins/agent/provider.ts";

// The judgements that decide whether a cut-off turn is retried or needs the person: the port is compared
// with the answers recorded for fixed inputs (test/goldens/provider.json, captured once).
// The answers for these fixed inputs, captured once in test/goldens/.
const recorded = JSON.parse(readFileSync(new URL("./goldens/provider.json", import.meta.url), "utf8"));

describe("provider errors", () => {
  test("every judgement is the recorded answer", () => {
    for (const row of recorded.errors) {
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
    expect(providerCut(entries)).toEqual(recorded.cut);
    // The person wrote in between: the count starts again.
    const afterPerson = [entries[0], entries[1], { type: "user", message: { content: "are you there?" } }, ...entries.slice(2)];
    expect(providerCut(afterPerson)).toEqual(recorded.cut_after_person);
    expect(providerCut([])).toBeNull();
  });

  test("what someone wrote, and what an agent said, are told apart", () => {
    expect(fromPerson({ type: "user", message: { content: "hello" } })).toBe("hello");
    expect(fromPerson({ type: "user", message: { content: [{ type: "tool_result", content: "x" }] } })).toBeNull();
    expect(fromPerson({ type: "message", message: { role: "user", content: "from omp" } })).toBe("from omp");
    expect(fromPerson({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "x" }] } })).toBeNull();
    expect(fromPerson({ type: "event_msg", payload: { type: "user_message", message: "hi" } })).toBe("hi");
    expect(fromPerson({ type: "assistant", message: { content: [{ type: "text", text: "x" }] } })).toBeNull();
    // Context and skills the CLI injects into a user line are not the person writing.
    expect(fromPerson({ type: "message", message: { role: "user", content: '<skill name="x">body</skill>' } })).toBeNull();
    expect(fromPerson({ type: "message", message: { role: "user", content: [{ type: "text", text: "<system-notice>hi</system-notice>" }] } })).toBeNull();
    // Only a whole injected block is filtered: a brief that starts with a heading, or a skill block
    // followed by words, is still someone's message.
    expect(fromPerson({ type: "message", message: { role: "user", content: "# AGENTS.md instructions for /repo\n\nYou work on one Herdr task." } }))
      .toBe("# AGENTS.md instructions for /repo\n\nYou work on one Herdr task.");
    expect(fromPerson({ type: "message", message: { role: "user", content: '<skill name="x">body</skill>\n\nreal words' } }))
      .toBe('<skill name="x">body</skill>\n\nreal words');
    expect(fromPerson({ type: "message", message: { role: "user", content: "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>hi</INSTRUCTIONS>\n\n<environment_context>x</environment_context>" } }))
      .toBeNull();
    // Claude's own user lines keep their base meaning: a task notification or reminder is still
    // a line written to the agent, not an omp/pi injection.
    expect(fromPerson({ type: "user", message: { content: "<system-reminder>x</system-reminder>" } })).toBe("<system-reminder>x</system-reminder>");
    expect(fromPerson({ type: "message", message: { role: "user", content: '<hc from="t1 person">hi</hc>' } })).toBe('<hc from="t1 person">hi</hc>');
    expect(said({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } })).toBe("done");
    expect(said({ type: "response_item", payload: { role: "assistant", content: [{ type: "output_text", text: "ok" }] } })).toBe("ok");
    expect(said({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done by omp" }] } })).toBe("done by omp");
    expect(said({ type: "user", message: { content: "x" } })).toBeNull();
  });

  test("a Claude user-line task notification does not swallow the next person message in chatTail", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-chattail-"));
    try {
      const log = join(dir, "claude.jsonl");
      writeFileSync(log, [
        { type: "user", message: { content: "the brief" } },
        { type: "assistant", message: { content: [{ type: "text", text: "working" }] } },
        { type: "user", message: { content: "<task-notification><task-id>abc</task-id><status>completed</status></task-notification>" } },
        { type: "user", message: { content: "are you there?" } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      const tail = chatTail(log, 12, 12_000);
      expect(tail).not.toContain("the brief");
      expect(tail).toContain("agent: working");
      expect(tail).toContain("person: are you there?");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("omp and pi provider errors count as cuts, and a good turn clears them", () => {
    const omp = [
      { type: "message", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: "go" } },
      { type: "message", id: "m1", timestamp: "2026-12-01T10:00:05.000Z", message: {
        role: "assistant", content: [], stopReason: "error", errorStatus: 429,
        errorMessage: "Mify: Too many requests (HTTP 429) (api_error)",
      } },
      { type: "model_usage", timestamp: "2026-12-01T10:00:06.000Z", role: "judge", stopReason: "error", errorMessage: "judge failed" },
    ];
    expect(providerCut(omp)).toMatchObject({ id: "m1", tries: 1, code: "", status: 429 });
    expect(providerError(providerCut(omp)!.text, "", 429)).toMatchObject({ passing: true, reason: "Rate limited" });
    const pi = [
      { type: "message", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: "go" } },
      { type: "message", id: "m2", timestamp: "2026-12-01T10:00:05.000Z", message: {
        role: "assistant", content: [], stopReason: "error",
        errorMessage: "Mify: connection lost mid-reply (connection reset by peer)",
      } },
    ];
    expect(providerCut(pi)).toMatchObject({ id: "m2", tries: 1 });
    expect(providerError(providerCut(pi)!.text)).toMatchObject({ passing: true, reason: "Connection dropped" });
    expect(providerCut([...pi, { type: "message", id: "m3", timestamp: "2026-12-01T10:01:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } }])).toBeNull();
    expect(providerCut([...pi, { type: "message", id: "m4", timestamp: "2026-12-01T10:01:00.000Z", message: { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Request was aborted" } }])).toBeNull();
  });

  test("the carry-on message names the reason and marks itself in the log", () => {
    expect(NUDGE).toContain("{}");
    expect(NUDGE).toContain(NUDGE_MARK);
  });
});
