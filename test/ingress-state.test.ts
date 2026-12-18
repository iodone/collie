// The service's Ingress state lives in the database: the lanes are rows, and the dedupe table is
// the event facts. A restart continues where it was, which is what `ingress.json` used to be for.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";

type Json = Record<string, any>;

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const event = await Bun.file(new URL("../protocol/fixtures/input.json", import.meta.url)).json();

/** A machine's own service over one state directory; a judgment asks a question, so a lane opens. */
const serviceOver = (dir: string): CollieService => new CollieService({
  stateDir: dir, ruleset,
  agent: { run: async () => [] },
  workspaces: { collie: { folder: dir } },
  runtime: { run: async () => "{}" },
  decide: () => ({
    decision: null,
    request: {
      kind: "question", prompt: "这条事件需要怎么处理？", context_ref: null, task_ref: null,
      receipt_ref: null, action_ref: null, supersedes_ref: null,
    },
    message: null,
  }),
});

describe("a restart", () => {
  test("keeps the lanes the service had, and dedupes from the ledger's own facts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-state-"));
    try {
      const first = serviceOver(dir);
      await first.process(event);
      const before = first.ingress.snapshot() as { lanes: [string, Json][] };
      expect(before.lanes).toHaveLength(1);

      // The same lane, and the same answer for a redelivery: nothing a restart needs was lost.
      const second = serviceOver(dir);
      expect(second.ingress.snapshot()).toEqual(before);
      expect((await second.handleEvent(event)).status).toBe("duplicate");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
