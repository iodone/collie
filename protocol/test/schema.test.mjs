import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkHygiene, createValidator, loadProtocol, loadSchemaDocs } from "../validate.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const protocolDir = join(here, "..");
const fixturesDir = join(protocolDir, "fixtures");
const { docs, validate } = await loadProtocol(protocolDir);

const fixture = async (name) => JSON.parse(await readFile(join(fixturesDir, `${name}.json`), "utf8"));
const clone = (value) => structuredClone(value);

function assertValid(data, target) {
  const result = validate(data, target);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
}

function assertInvalid(data, target, keyword) {
  const result = validate(data, target);
  assert.equal(result.valid, false, `expected invalid ${target}`);
  assert.ok(result.errors.some((error) => error.keyword === keyword), JSON.stringify(result.errors));
}

const ids = {
  case: "urn:collie:case:v1",
  result: "urn:collie:coordinator-result:v1",
  decision: "urn:collie:decision:v2",
  delivery: "urn:collie:delivery:v1",
  event: "urn:collie:event:v1",
  message: "urn:collie:message:v1",
  receipt: "urn:collie:receipt:v1",
  request: "urn:collie:request:v1",
  ruleset: "urn:collie:ruleset:v1",
  task: "urn:collie:task:v1",
};

test("十个 schema 完整装载，Card 不再是持久协议", () => {
  assert.deepEqual(docs.map((doc) => doc.name), [
    "case.schema.json",
    "coordinator-result.schema.json",
    "decision.schema.json",
    "delivery.schema.json",
    "event.schema.json",
    "message.schema.json",
    "receipt.schema.json",
    "request.schema.json",
    "ruleset.schema.json",
    "task.schema.json",
  ]);
  assert.equal(docs.some((doc) => doc.name === "card.schema.json"), false);
  assert.ok(docs.every((doc) => doc.schema.$id));
});

test("十一个 fixtures 全部通过各自 schema", async () => {
  for (const [name, target] of Object.entries(ids)) {
    assertValid(await fixture(name === "result" ? "coordinator-result" : name), target);
  }
  assertValid(await fixture("reply"), ids.message);
});

test("schema 卫生检查拒绝空描述、占位词、未知关键字和失效引用", async () => {
  assert.deepEqual(checkHygiene(docs).problems, []);

  const empty = clone(docs);
  empty[0].schema.description = " ";
  assert.ok(checkHygiene(empty).problems.some((problem) => problem.includes("description")));

  const placeholder = clone(docs);
  placeholder[0].schema.description = "TODO";
  assert.ok(checkHygiene(placeholder).problems.some((problem) => problem.includes("TODO")));

  const unknown = clone(docs);
  unknown[0].schema.contains = {};
  assert.ok(checkHygiene(unknown).problems.some((problem) => problem.includes("未知关键字")));

  const badRef = clone(docs);
  badRef[0].schema.properties.message.$ref = "urn:missing:v1";
  assert.ok(checkHygiene(badRef).problems.some((problem) => problem.includes("$ref")));
  const badRefData = await fixture("case");
  assert.throws(() => createValidator(badRef).validate(badRefData, ids.case), /\$ref 无法解析/);

  const loaded = await loadSchemaDocs(protocolDir);
  assert.equal(loaded.length, 10);
});

test("Event 保持指令数据分离", async () => {
  const event = await fixture("event");
  for (const key of ["cwd", "agent", "access"]) {
    const invalid = { ...clone(event), [key]: "injected" };
    assertInvalid(invalid, ids.event, "additionalProperties");
  }
  assertInvalid({ ...clone(event), data_ref: "https://example.com/body" }, ids.event, "pattern");
  assertInvalid({ ...clone(event), title: "-unsafe" }, ids.event, "pattern");
  assertInvalid({ ...clone(event), title: "unsafe {id}" }, ids.event, "pattern");
});

test("Event 与 Message 可声明 revision，形状固定", async () => {
  const event = await fixture("event");
  const message = await fixture("message");
  const revision = { kind: "git", value: "814d388a", ref: "feat/x" };
  assertValid({ ...clone(event), revision }, ids.event);
  assertValid({ ...clone(message), revision }, ids.message);
  // 没有版本概念的来源不带这个字段。
  assertValid(clone(event), ids.event);
  assertInvalid({ ...clone(event), revision: { kind: "git" } }, ids.event, "required");
  assertInvalid({ ...clone(event), revision: { kind: "Git", value: "x" } }, ids.event, "pattern");
  assertInvalid({ ...clone(event), revision: { kind: "git", value: "x", extra: 1 } }, ids.event, "additionalProperties");
});

test("Ruleset 保留七条护栏和冻结预算", async () => {
  const ruleset = await fixture("ruleset");
  assertInvalid({ ...clone(ruleset), ask_first: ruleset.ask_first.slice(1) }, ids.ruleset, "minItems");
  const renamed = clone(ruleset);
  renamed.ask_first[0] = "unknown";
  assertInvalid(renamed, ids.ruleset, "enum");
  assertInvalid({ ...clone(ruleset), max_hops: 9 }, ids.ruleset, "const");
  assertInvalid({ ...clone(ruleset), budget: { ...ruleset.budget, scope: "space" } }, ids.ruleset, "const");
});

test("Message fixture 合法且对象类型不被枚举锁死", async () => {
  const message = await fixture("message");
  assertValid(message, ids.message);
  assertValid({ ...clone(message), object: { kind: "deployment", id: "deploy-1" } }, ids.message);
  assertInvalid({ ...clone(message), source: "human", type: "human.reply" }, ids.message, "required");
});

test("Reply fixture 合法并强制 human.reply 形状", async () => {
  const reply = await fixture("reply");
  assertValid(reply, ids.message);

  const ordinary = clone(reply);
  ordinary.type = "human.message";
  assertInvalid(ordinary, ids.message, "not");

  const wrongSource = clone(reply);
  wrongSource.source = "gitlab";
  assertInvalid(wrongSource, ids.message, "const");

  const later = clone(reply);
  later.reply = { ...later.reply, option: "later", message: "", snooze_until: null };
  assertInvalid(later, ids.message, "type");
  later.reply.snooze_until = "2026-11-13T12:00:00Z";
  assertValid(later, ids.message);

  later.reply.request_id = null;
  assertInvalid(later, ids.message, "type");
});

test("Decision v2 fixture 不含旧生命周期或 Card 字段", async () => {
  const decision = await fixture("decision");
  for (const field of ["state", "settled", "card", "human_boundary", "ack", "receipt_ref", "decision_ref"]) {
    assert.equal(field in decision, false);
    assertInvalid({ ...clone(decision), [field]: null }, ids.decision, "additionalProperties");
  }
  assert.equal("coordinator_ref" in decision.run, false);
  assertInvalid({ ...clone(decision), run: { ...decision.run, coordinator_ref: null } }, ids.decision, "additionalProperties");
});

test("Decision v2 必须包含 occurrence、risk 和 run", async () => {
  const decision = await fixture("decision");
  for (const field of ["occurrence", "risk", "run"]) {
    const invalid = clone(decision);
    delete invalid[field];
    assertInvalid(invalid, ids.decision, "required");
  }
});

test("Decision run.task_ref 必填、可空并支持 continuation", async () => {
  const decision = await fixture("decision");
  const run = clone(decision.run);
  delete run.task_ref;
  assertInvalid({ ...clone(decision), run }, ids.decision, "required");
  assertInvalid({ ...clone(decision), run: { kind: "execute", task_ref: null } }, ids.decision, "enum");

  const continuation = clone(decision);
  continuation.id = "dc_continue0001";
  continuation.supersedes_ref = decision.id;
  continuation.actions = [{ kind: "noop", risk_tags: [] }];
  continuation.run = { kind: "review", task_ref: "COLL-42" };
  assertValid(continuation, ids.decision);
});

test("Decision actions 只有执行动作，spawn 不携带旧门禁", async () => {
  const decision = await fixture("decision");
  for (const kind of ["ask", "accept", "archive", "drop"]) {
    const invalid = clone(decision);
    invalid.actions = [{ kind, risk_tags: [] }];
    assertInvalid(invalid, ids.decision, "enum");
  }
  const invalidSpawn = clone(decision);
  invalidSpawn.actions[0].spawn.review = true;
  assertInvalid(invalidSpawn, ids.decision, "additionalProperties");

  const missingPayload = clone(decision);
  missingPayload.actions = [{ kind: "emit_command", risk_tags: ["outbound_message"] }];
  assertInvalid(missingPayload, ids.decision, "required");
});

test("Decision risk 使用 requires_approval 且风险命中必须授权", async () => {
  const decision = await fixture("decision");
  assertInvalid({ ...clone(decision), risk: { tags: [], forced_waiting: false } }, ids.decision, "additionalProperties");
  assertInvalid({
    ...clone(decision),
    risk: { tags: ["outbound_message"], requires_approval: false },
  }, ids.decision, "const");
});

test("Question Request 独立存在且没有 options 或 suggestions", async () => {
  const request = await fixture("request");
  assert.equal(request.kind, "question");
  assert.equal(request.task_ref, null);
  assert.equal(request.action_ref, null);
  assertInvalid({ ...clone(request), options: ["accept"] }, ids.request, "additionalProperties");
  assertInvalid({ ...clone(request), suggestions: [] }, ids.request, "additionalProperties");
  assertInvalid({ ...clone(request), action_ref: "dc_01h9z3k7m2n4p6q9:0" }, ids.request, "type");
});

test("Approval Request 必须带规范 action_ref", async () => {
  const request = await fixture("request");
  const decision = await fixture("decision");
  const approval = {
    ...clone(request),
    kind: "approval",
    request_id: "req_approval01",
    action_ref: `${decision.id}:0`,
    created_by: "system",
  };
  assertValid(approval, ids.request);
  assertInvalid({ ...clone(approval), action_ref: null }, ids.request, "type");
  assertInvalid({ ...clone(approval), action_ref: `${decision.id}:00` }, ids.request, "pattern");
  assertInvalid({ ...clone(approval), action_ref: "COLL-42:0" }, ids.request, "pattern");
});

test("CoordinatorResult 支持独立 Question、Decision 和 Chat message", async () => {
  const result = await fixture("coordinator-result");
  assertValid(result, ids.result);
  assertValid({ decision: await fixture("decision"), request: null, message: null }, ids.result);
  assertValid({ decision: null, request: null, message: "可以，保持兼容。" }, ids.result);
  assertValid({ decision: null, request: await fixture("request"), message: "请选择。" }, ids.result);
});

test("CoordinatorResult 拒绝全空、空白 message 和未知字段", async () => {
  assertInvalid({ decision: null, request: null, message: null }, ids.result, "anyOf");
  assertInvalid({ decision: null, request: null, message: "  \n" }, ids.result, "pattern");
  assertInvalid({ decision: null, request: null }, ids.result, "required");
  assertInvalid({ decision: null, request: null, message: "ok", card: null }, ids.result, "additionalProperties");
});

test("Case 使用 CoordinatorResult，快照包含 pending Request 身份", async () => {
  const value = await fixture("case");
  assertValid(value, ids.case);
  assert.equal(value.instruction.output_contract, ids.result);

  const oldOutput = clone(value);
  oldOutput.instruction.output_contract = "urn:collie:decision:v1";
  assertInvalid(oldOutput, ids.case, "const");

  const oldQueue = clone(value);
  oldQueue.snapshot.queue = [{ key: "old", why: "old" }];
  assertInvalid(oldQueue, ids.case, "additionalProperties");

  const activeRequest = clone(value);
  activeRequest.snapshot.active = [{
    decision_id: null,
    task_ref: null,
    request_id: "req_scope01",
    context_ref: "ca_01h9z3k7m2n4p6q8",
    kind: null,
    goal: "选择接口兼容范围",
    detail_ref: null,
    task_state: null,
  }];
  assertValid(activeRequest, ids.case);
  activeRequest.snapshot.active[0].decision_state = "waiting";
  assertInvalid(activeRequest, ids.case, "additionalProperties");
});

test("Receipt 与 Task fixtures 保持四态执行和 ready 凭据约束", async () => {
  const receipt = await fixture("receipt");
  assertInvalid({ ...clone(receipt), proof: { ...receipt.proof, refs: [] } }, ids.receipt, "minItems");
  const task = await fixture("task");
  assertInvalid({ ...clone(task), state: "failed" }, ids.task, "enum");
  assertInvalid({ ...clone(task), state: "ready", summary: null }, ids.task, "type");
});
