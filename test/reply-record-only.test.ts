import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { askOf } from "../protocol/invariants.mjs";

type Json = Record<string, any>;

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const event = await Bun.file(new URL("../protocol/fixtures/input.json", import.meta.url)).json();

const scratch = (): string => mkdtempSync(join(tmpdir(), "collie-reply-record-"));

const question = (prompt: string) => ({
  decision: null,
  request: {
    kind: "question", prompt, context_ref: null, task_ref: null, receipt_ref: null,
    action_ref: null, supersedes_ref: null,
  },
  message: null,
});

describe("a Reply that is already with a Assistant", () => {
  test("a comment records the fact, starts no judgment, and leaves the question pending", async () => {
    const dir = scratch();
    let judged = 0;
    try {
      const service = new CollieService({
        stateDir: dir, ruleset,
        agent: { run: async () => [] },
        workspaces: { collie: { folder: dir } },
        runtime: { run: async () => "{}" },
        decide: (job: Json) => { judged += 1; return question("这条事件需要怎么处理？"); },
      });
      const [asked] = await service.process(event);
      expect(askOf(asked.request)?.kind).toBe("question");
      const factsBefore = service.ledger.decisions.length;
      const judgedBefore = judged;

      const outcome = await service.reply({
        request_id: asked.request!.id, space: "collie",
        message: "构建 pr，然后 merge 吧", turn_id: "turn-record-only", record_only: true,
      });

      // The human Reply is a fact in the ledger…
      expect(service.ledger.inputs.some((m: Json) => m.reply?.turn_id === "turn-record-only")).toBe(true);
      // …and nothing else happened: no second Assistant run, no Case, no Decision.
      expect(outcome.result).toBeNull();
      expect(judged).toBe(judgedBefore);
      expect(service.ledger.decisions.length).toBe(factsBefore);
      // A reply without an option is a comment, not an answer: the Request stays pending.
      expect(service.ledger.pendingAsks("2026-12-03T00:00:00Z").map((item: Json) => item.id))
        .toEqual([asked.request!.id]);
      const lane = (service.ingress.snapshot().lanes as [string, any][])
        .find(([key]) => key === "assistant:mr:mr!93")?.[1];
      expect(lane?.open).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a structured answer still settles when recorded for the pane", async () => {
    const dir = scratch();
    let judged = 0;
    try {
      const service = new CollieService({
        stateDir: dir, ruleset,
        agent: { run: async () => [] },
        workspaces: { collie: { folder: dir } },
        runtime: { run: async () => "{}" },
        decide: (job: Json) => { judged += 1; return question("这条事件需要怎么处理？"); },
      });
      const [asked] = await service.process(event);
      const factsBefore = service.ledger.decisions.length;
      const judgedBefore = judged;
      await service.reply({
        request_id: asked.request!.id, space: "collie", option: "drop",
        message: "", turn_id: "turn-record-only-option", record_only: true,
      });
      expect(judged).toBe(judgedBefore);
      expect(service.ledger.decisions.length).toBe(factsBefore);
      expect(service.ledger.pendingAsks("2026-12-03T00:00:00Z")).toEqual([]);
      const lane = (service.ingress.snapshot().lanes as [string, any][])
        .find(([key]) => key === "assistant:mr:mr!93")?.[1];
      expect(lane?.open).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("without record_only a Task steering Reply is judged, as before", async () => {
    const dir = scratch();
    let judged = 0;
    try {
      const service = new CollieService({
        stateDir: dir, ruleset,
        agent: { run: async () => [] },
        workspaces: { collie: { folder: dir } },
        runtime: { run: async () => "{}" },
        decide: (job: Json) => { judged += 1; return question("这条事件需要怎么处理？"); },
      });
      const [asked] = await service.process(event);
      const judgedBefore = judged;
      await service.reply({
        space: "collie", task_ref: "HAT-99",
        message: "继续", turn_id: "turn-judged",
      });
      expect(judged).toBeGreaterThan(judgedBefore);
      expect(askOf(asked.request)?.kind).toBe("question");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
