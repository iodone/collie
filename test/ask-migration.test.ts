// A database written before asks were Decisions: its Request rows become the Decisions that ask.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStateDb } from "../plugins/state/db.ts";
import { openLedger } from "../plugins/state/ledger.ts";
import { askOf, pendingAsk } from "../protocol/invariants.mjs";

type Json = Record<string, any>;

const event = {
  id: "ev_01h9z3k7m2n4p6q8", source: "gitlab", key: "mr!93@head_sha", received_at: "2026-12-03T10:00:00Z",
  object: { kind: "mr", id: "mr!93" },
  merge: { lane_key: "coordinator:mr:mr!93", object_key: "mr:mr!93" },
  space_candidates: ["alpha"],
};
const request = (request_id: string, supersedes_ref: string | null) => ({
  kind: "question", request_id, space: "alpha", origin: "event", input_ref: event.id,
  prompt: "需要选择哪个目标？", context_ref: null, task_ref: null, receipt_ref: null,
  action_ref: null, supersedes_ref, created_at: "2026-12-03T10:00:05Z", created_by: "coordinator",
});
const reply = {
  id: "msg_reply0001", source: "human", key: "turn:turn-1", received_at: "2026-12-03T10:05:00Z",
  reply: {
    request_id: "req_scope01", task_ref: null, receipt_ref: null,
    option: "accept", snooze_until: null, message: "", turn_id: "turn-1",
  },
};

test("a Request row becomes the ask Decision that asks it, and the reply still answers it", () => {
  const dir = mkdtempSync(join(tmpdir(), "collie-ask-migration-"));
  try {
    const db = openStateDb(dir);
    const insert = db.query("INSERT INTO facts (kind, id, source, key, space, points_at, object_key, at, origin, body)"
      + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run("input", event.id, event.source, event.key, "alpha", null, event.merge.object_key, event.received_at, "event", JSON.stringify(event));
    insert.run("request", "req_scope01", null, null, "alpha", event.id, null, "2026-12-03T10:00:05Z", null, JSON.stringify(request("req_scope01", null)));
    insert.run("request", "req_scope02", null, null, "alpha", event.id, null, "2026-12-03T10:00:06Z", null, JSON.stringify(request("req_scope02", "req_scope01")));
    insert.run("input", reply.id, reply.source, reply.key, "alpha", null, null, reply.received_at, "human", JSON.stringify(reply));

    const ledger = openLedger(db, join(dir, "state.db"));
    expect(ledger.asks).toHaveLength(2);
    const [first, second] = ledger.asks;
    // What the ask says is kept; what identifies it is now a Decision's.
    expect(askOf(first)).toMatchObject({ kind: "question", prompt: "需要选择哪个目标？" });
    expect(first.id).toStartWith("dc_");
    expect(first).toMatchObject({
      space: "alpha", origin: "event", input_ref: event.id,
      decided_by: "coordinator", decided_at: "2026-12-03T10:00:05Z",
      occurrence: { object_key: "mr:mr!93", kind: "mr", round: 1, hops: 0 },
      actions: [{ kind: "ask", risk_tags: [] }],
      risk: { tags: [], requires_approval: false },
      run: { kind: "build", task_ref: null },
    });
    // The new ask supersedes the old one by its new id.
    expect(second.supersedes_ref).toBe(first.id);
    // A person's answer still answers the ask it was written for.
    const answered = ledger.inputs.find((input: Json) => input.reply) as Json;
    expect(answered.reply.request_id).toBe(first.id);

    const now = "2026-12-03T11:00:00Z";
    const replies = ledger.withReply("input");
    expect(pendingAsk(first, ledger.asks, replies, now)).toBe(false);
    expect(pendingAsk(second, ledger.asks, replies, now)).toBe(true);

    // Opening the database again changes nothing.
    expect(openLedger(db).asks.map((ask) => ask.id)).toEqual([first.id, second.id]);
    expect(db.query("SELECT COUNT(*) AS n FROM facts WHERE kind = 'request'").get()).toEqual({ n: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
