import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";

type Json = Record<string, any>;

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const event = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();
const receiptFixture = await Bun.file(new URL("../protocol/fixtures/receipt.json", import.meta.url)).json();

const scratch = (): string => mkdtempSync(join(tmpdir(), "collie-spawn-contract-"));
const notifications = (dir: string): string[] => readdirSync(join(dir, "notifications")).sort();

/** A Task adapter that answers everything with nothing, so only the contract is under test. */
const inertAgent = async (): Promise<Json> => [];

const spawnAction = (spawn: Json) => ({
  decision: {
    why: "MR update needs a worker",
    actions: [{ kind: "spawn_task", risk_tags: [], spawn }],
    run: { kind: "build", task_ref: null },
  },
  request: null,
  message: null,
});

const receiptFor = (decisionId: string, refs: string[]): Json => ({
  ...structuredClone(receiptFixture),
  id: "rc_proof0000000001",
  decision_ref: decisionId,
  task: { ...receiptFixture.task, id: "MIER-1", space: "collie" },
  proof: { ...receiptFixture.proof, refs },
});

async function adopted(dir: string): Promise<{ service: CollieService; decisionId: string }> {
  const service = new CollieService({
    stateDir: dir, ruleset, agent: { run: inertAgent },
    workspaces: { collie: { folder: dir } },
  });
  const created = await service.adoptTicket({ space: "collie", task_ref: "MIER-1", title: "Review", brief: "review it", kind: "review" });
  return { service, decisionId: created.decision_id };
}

describe("the spawn contract", () => {
  test("a spawn that omits repodir, acceptance or proof_required is refused", async () => {
    const dir = scratch();
    try {
      const service = new CollieService({
        stateDir: dir, ruleset, agent: { run: inertAgent },
        workspaces: { collie: { folder: dir } },
        decide: () => spawnAction({ title: "Review", brief_ref: "/tmp/brief.md", base: "current", access: "edit" }),
      });
      // The Decision never reaches the ledger: the output contract refuses it first.
      await expect(service.process(event)).rejects.toThrow("urn:collie:coordinator-result:v1");
      expect(service.ledger.decisions).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.each([
    ["repodir", { acceptance: ["改动已提交"], proof_required: ["commit:*"] }],
    ["acceptance", { repodir: null, proof_required: ["commit:*"] }],
    ["proof_required", { repodir: null, acceptance: ["改动已提交"] }],
  ])("a spawn without %s is refused on its own", async (missing, present) => {
    const dir = scratch();
    try {
      const service = new CollieService({
        stateDir: dir, ruleset, agent: { run: inertAgent },
        workspaces: { collie: { folder: dir } },
        decide: () => spawnAction({ title: "Review", brief_ref: "/tmp/brief.md", base: "current", access: "edit", ...present }),
      });
      await expect(service.process(event)).rejects.toThrow("urn:collie:coordinator-result:v1");
      expect(service.ledger.decisions).toEqual([]);
      expect(missing).toBeTruthy();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a spawn that says where it runs, what acceptance is and what proof must contain is accepted", async () => {
    const dir = scratch();
    mkdirSync(join(dir, ".git"), { recursive: true });
    try {
      const service = new CollieService({
        stateDir: dir, ruleset, agent: { run: inertAgent },
        workspaces: { collie: { folder: dir } },
        decide: () => spawnAction({
          title: "Review", brief_ref: "/tmp/brief.md", base: "current", access: "edit",
          repodir: dir, acceptance: ["评论已发出"], proof_required: ["commit:*"],
        }),
      });
      // The spawn is judged and executed; the failure that follows is the inert adapter's, not
      // the contract's.
      await expect(service.process(event)).rejects.toThrow(/canonical task ref|collie-task add/);
      expect(service.ledger.decisions.some((decision) => decision.actions.some((action: Json) => action.kind === "spawn_task"))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("a delivery has to be checkable", () => {
  test("a receipt whose proof has no commit or file anchor is recorded and asked about", async () => {
    const dir = scratch();
    try {
      const { service, decisionId } = await adopted(dir);
      const result = await service.acceptReceipt(decisionId, receiptFor(decisionId, ["artifact:art-proof-1", "cmd:node --test"]), dir);
      expect(result.decision).toBeNull();
      expect(result.request?.kind).toBe("question");
      expect(result.request?.prompt).toContain("无法核对");
      // The question belongs to the Task it is about, so it composes into that Work item.
      expect(result.request?.task_ref).toBe("MIER-1");
      expect(result.request?.receipt_ref).toBe("rc_proof0000000001");
      // The receipt is still a fact; what is refused is accepting it.
      expect(service.ledger.receipts).toHaveLength(1);
      expect(notifications(dir)).toEqual([`${result.request!.request_id}.json`]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a receipt with no refs at all is recorded and asked about", async () => {
    const dir = scratch();
    try {
      const { service, decisionId } = await adopted(dir);
      const result = await service.acceptReceipt(decisionId, receiptFor(decisionId, []), dir);
      expect(result.decision).toBeNull();
      expect(result.request?.prompt).toContain("proof.refs 为空");
      expect(result.request?.task_ref).toBe("MIER-1");
      expect(result.request?.receipt_ref).toBe("rc_proof0000000001");
      expect(service.ledger.receipts).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a receipt that misses an anchor the spawning Decision required is asked about", async () => {
    const dir = scratch();
    try {
      const { service, decisionId } = await adopted(dir);
      // The Decision that spawned this Task demanded a specific file, not just any commit.
      service.ledger.append("decision", {
        id: "dc_proofreq00001", key: "gitlab:mr!93@head_sha", space: "collie", origin: "event",
        why: "needs a test file", decided_by: "coordinator", decided_at: "2026-11-13T09:00:00Z",
        occurrence: { object_key: "mr:mr!93", kind: "mr", round: 1, hops: 0 },
        actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
          title: "Review", brief_ref: "/tmp/brief.md", base: "current", access: "edit",
          repodir: null, acceptance: ["测试通过"], proof_required: ["file:tests/pipeline.test.ts"],
        } }],
        risk: { tags: [], requires_approval: false }, run: { kind: "build", task_ref: "MIER-1" },
      });
      const result = await service.acceptReceipt(decisionId, receiptFor(decisionId, ["commit:9f2c1ab"]), dir);
      expect(result.decision).toBeNull();
      expect(result.request?.prompt).toContain("file:tests/pipeline.test.ts");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a receipt with a commit anchor is accepted and judged", async () => {
    const dir = scratch();
    try {
      const { service, decisionId } = await adopted(dir);
      const result = await service.acceptReceipt(decisionId, receiptFor(decisionId, ["commit:9f2c1ab"]), dir);
      expect(result.request).toBeNull();
      expect(result.decision?.actions[0].kind).toBe("noop");
      expect(service.ledger.requests).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
