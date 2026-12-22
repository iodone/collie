import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { askOf } from "../protocol/invariants.mjs";
import { scratchRoot, seedList } from "./support/store.ts";
import { readList, storePath } from "../plugins/task/store.ts";

type Json = Record<string, any>;

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const event = await Bun.file(new URL("../protocol/fixtures/input.json", import.meta.url)).json();
const receiptFixture = await Bun.file(new URL("../protocol/fixtures/receipt.json", import.meta.url)).json();

const scratch = (): string => mkdtempSync(join(tmpdir(), "collie-spawn-contract-"));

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
  const created = await service.inboxAdopt({ space: "collie", task_ref: "MIER-1", title: "Review", brief: "review it", kind: "review" });
  return { service, decisionId: created.decision_id };
}

/** What a real spawn leaves in the ledger: the Decision that named the anchors, and the bound
 * Decision that names the Task and supersedes it with no action of its own. */
const spawned = (service: CollieService, proofRequired: string[]): void => {
  service.ledger.append("decision", {
    id: "dc_proofspawn0001", key: "gitlab:mr!93@head_sha", space: "collie", origin: "event",
    why: "needs a test file", decided_by: "assistant", decided_at: "2026-11-13T09:00:00Z",
    occurrence: { object_key: "mr:mr!93", kind: "mr", round: 1, hops: 0 },
    actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
      title: "Review", brief_ref: "/tmp/brief.md", base: "current", access: "edit",
      repodir: null, acceptance: ["测试通过"], proof_required: proofRequired,
    } }],
    risk: { tags: [], requires_approval: false }, run: { kind: "build", task_ref: null },
  });
  service.ledger.append("decision", {
    id: "dc_proofbound0001", key: "gitlab:mr!93@head_sha", space: "collie", origin: "event",
    why: "needs a test file", decided_by: "system", decided_at: "2026-11-13T09:00:01Z",
    occurrence: { object_key: "mr:mr!93", kind: "mr", round: 2, hops: 0 },
    actions: [{ kind: "noop", risk_tags: [] }],
    risk: { tags: [], requires_approval: false }, run: { kind: "build", task_ref: "MIER-1" },
    supersedes_ref: "dc_proofspawn0001",
  });
};

test("accepting a receipt closes the Task's agents in the store that holds it", async () => {
  const dir = scratch();
  try {
    const killed: string[] = [];
    seedList(scratchRoot(dir), dir, { prefix: "MIER", next: 2, tasks: [{ id: 1, title: "Review", state: "running", created_at: 1 }] });
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: inertAgent },
      workspaces: { collie: { folder: dir } },
      taskStore: { dir },
      runtime: {
        run: async (_file, args) => {
          if (args[0] === "ls") return JSON.stringify({ terminals: [{ address: "t1", state: "live" }] });
          if (args[0] === "kill") { killed.push(String(args[1])); return "{}"; }
          return "{}";
        },
      },
    });
    const created = await service.inboxAdopt({ space: "collie", task_ref: "MIER-1", title: "Review", brief: "review it", kind: "review" });
    await service.acceptReceipt(created.decision_id, receiptFor(created.decision_id, []), dir);
    expect(killed).toEqual(["t1"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a review that did not pass ends by itself; one that passed stays ready", async () => {
  const dir = scratch();
  try {
    const verdictOf = async (verdict: "pass" | "fail"): Promise<{ state: string; done_by: string | null }> => {
      const root = scratchRoot(dir);
      // The agent already said ready; what the receipt carries is the round's own verdict.
      seedList(root, dir, { prefix: "MIER", next: 2, tasks: [{ id: 1, title: "Review", state: "ready", created_at: 1 }] });
      const service = new CollieService({
        stateDir: dir, ruleset, agent: { run: inertAgent },
        workspaces: { collie: { folder: dir } },
        taskStore: { dir },
        runtime: { run: async () => "{}" },
      });
      const created = await service.inboxAdopt({ space: "collie", task_ref: "MIER-1", title: "Review", brief: "review it", kind: "review" });
      await service.acceptReceipt(created.decision_id, { ...receiptFor(created.decision_id, []), verdict }, dir);
      const task = readList(root, storePath(root, dir).slug)?.tasks[0];
      return { state: task.state, done_by: task.done_by ?? null };
    };
    expect(await verdictOf("fail")).toEqual({ state: "done", done_by: "system" });
    expect(await verdictOf("pass")).toEqual({ state: "ready", done_by: null });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a review round written with run.kind build still closes on a fail, and an anchor Collie cannot derive is not asked for", async () => {
  const dir = scratch();
  try {
    const root = scratchRoot(dir);
    seedList(root, dir, { prefix: "MIER", next: 2, tasks: [{ id: 1, title: "Review", state: "ready", created_at: 1 }] });
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: inertAgent },
      workspaces: { collie: { folder: dir } },
      taskStore: { dir },
      runtime: { run: async () => "{}" },
    });
    service.ledger.append("decision", {
      id: "dc_reviewspawn0001", key: "human:item:review", space: "collie", origin: "human",
      why: "派一轮评审", decided_by: "assistant", decided_at: "2026-11-13T09:00:00Z",
      playbook: { name: "review", version: 7 },
      occurrence: { object_key: "none:msg_review", kind: "none", round: 1, hops: 0 },
      actions: [{ kind: "spawn_task", risk_tags: [], spawn: {
        title: "Review", brief_ref: "/tmp/brief.md", base: "current", access: "read", repodir: null,
        acceptance: ["评审结论已给出"], proof_required: ["note:*"],
      } }],
      risk: { tags: [], requires_approval: false }, run: { kind: "build", task_ref: null },
    });
    service.ledger.append("decision", {
      id: "dc_reviewbound0001", key: "human:item:review", space: "collie", origin: "human",
      why: "绑定评审 Task", decided_by: "system", decided_at: "2026-11-13T09:00:01Z",
      occurrence: { object_key: "none:msg_review", kind: "none", round: 2, hops: 0 },
      actions: [{ kind: "noop", risk_tags: [] }],
      risk: { tags: [], requires_approval: false }, run: { kind: "build", task_ref: "MIER-1" },
      supersedes_ref: "dc_reviewspawn0001",
    });
    await service.acceptReceipt("dc_reviewbound0001", { ...receiptFor("dc_reviewbound0001", []), verdict: "fail" }, dir);
    const task = readList(root, storePath(root, dir).slug)?.tasks[0];
    expect(task.state).toBe("done");
    expect(task.done_by).toBe("system");
    // The note:* the spawn asked for cannot be derived, so it is not turned into a question.
    expect(service.ledger.asks.filter((ask) => String(askOf(ask)?.prompt ?? "").includes("凭据"))).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


describe("the spawn contract", () => {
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
      await expect(service.process(event)).rejects.toThrow("urn:collie:decision:v2");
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

describe("a delivery has to be checkable by someone", () => {
  test("a receipt with no commit and no changed file is accepted: the person opens its proof", async () => {
    const dir = scratch();
    try {
      const { service, decisionId } = await adopted(dir);
      // A review changes nothing, so it has no anchor to derive. Its conclusion is in the proof
      // the person opens, which is exactly what "checkable" means here.
      const result = await service.acceptReceipt(decisionId, receiptFor(decisionId, []), dir);
      expect(result.request).toBeNull();
      expect(service.ledger.receipts).toHaveLength(1);
      expect(service.ledger.asks).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a receipt whose refs are not machine anchors is accepted too", async () => {
    const dir = scratch();
    try {
      const { service, decisionId } = await adopted(dir);
      const result = await service.acceptReceipt(decisionId, receiptFor(decisionId, ["artifact:art-proof-1", "cmd:node --test"]), dir);
      expect(result.request).toBeNull();
      expect(service.ledger.asks).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a receipt that misses an anchor the spawning Decision required is asked about", async () => {
    const dir = scratch();
    try {
      const { service, decisionId } = await adopted(dir);
      // The Decision that spawned this Task demanded a specific file, not just any commit.
      spawned(service, ["file:tests/pipeline.test.ts"]);
      const result = await service.acceptReceipt(decisionId, receiptFor(decisionId, ["commit:9f2c1ab"]), dir);
      expect(result.decision).toBeNull();
      expect(askOf(result.request)?.prompt).toContain("file:tests/pipeline.test.ts");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an anchor that ends in * is a prefix, so the vocabulary the template names is satisfiable", async () => {
    const dir = scratch();
    try {
      const { service, decisionId } = await adopted(dir);
      spawned(service, ["commit:*"]);
      const result = await service.acceptReceipt(decisionId, receiptFor(decisionId, ["commit:9f2c1ab"]), dir);
      expect(result.request).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a receipt with a commit anchor is accepted and judged", async () => {
    const dir = scratch();
    try {
      const { service, decisionId } = await adopted(dir);
      const result = await service.acceptReceipt(decisionId, receiptFor(decisionId, ["commit:9f2c1ab"]), dir);
      expect(result.request).toBeNull();
      expect(result.decision?.actions[0].kind).toBe("noop");
      expect(service.ledger.asks).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
