import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";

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

describe("a Reply that is already with a Coordinator", () => {
  test("records the fact, starts no judgment, and closes the lane the question came from", async () => {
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
      expect(asked.request?.kind).toBe("question");
      const factsBefore = service.ledger.decisions.length + service.ledger.requests.length;
      const judgedBefore = judged;

      const outcome = await service.reply({
        request_id: asked.request!.request_id, space: "collie",
        message: "构建 pr，然后 merge 吧", turn_id: "turn-record-only", record_only: true,
      });

      // The human Reply is a fact in the ledger…
      expect(service.ledger.inputs.some((m: Json) => m.reply?.turn_id === "turn-record-only")).toBe(true);
      // …and nothing else happened: no second Coordinator run, no Case, no Decision.
      expect(outcome.result).toBeNull();
      expect(judged).toBe(judgedBefore);
      expect(service.ledger.decisions.length + service.ledger.requests.length).toBe(factsBefore);
      // The question is answered, so its lane closes and a later update can be judged.
      const lane = (service.ingress.snapshot().lanes as [string, any][])
        .find(([key]) => key === "coordinator:mr:mr!93")?.[1];
      expect(lane?.open).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("without record_only the same Reply is judged, as before", async () => {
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
        request_id: asked.request!.request_id, space: "collie",
        message: "继续", turn_id: "turn-judged",
      });
      expect(judged).toBeGreaterThan(judgedBefore);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
