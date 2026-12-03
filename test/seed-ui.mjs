import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const state = process.argv[2] ?? join(homedir(), ".local", "state", "collie");
const receipt = JSON.parse(readFileSync(new URL("../protocol/fixtures/receipt.json", import.meta.url), "utf8"));
const queuePath = join(state, "queue.json");
let queue = { tasks: [], decisions: [], requests: [] };
try { queue = { ...queue, ...JSON.parse(readFileSync(queuePath, "utf8")) }; } catch {}
const at = "2026-11-16T10:00:00Z";
const reviewReceipt = {
  ...receipt,
  id: "rc_uitest01",
  decision_ref: "dc_uitest003",
  summary: "【UI 测试】双循环 Ticket 详情已准备好",
  details: "- 统一 Task 与 Request 视图\n- 展示变更、检查和 Proof\n- 在 Inbox 内完成 Review",
  proof: {
    id: "seed-proof-0001",
    title: "【UI测试】交付凭据 · Proof",
    refs: ["commit:ef57b5e", "cmd:npm test", "mods/collie-inbox/main.js"],
    text: "Ticket detail proof rendered",
  },
};
const artifactReceipt = {
  ...reviewReceipt,
  id: "rc_uitest02",
  decision_ref: "dc_uitest009",
  received_at: "2026-11-16T10:05:00Z",
  summary: "【UI测试】Receipt 已准备好",
  details: "- Receipts tab 显示每次 ready 的交付回执\n- 点击 Receipt 查看 summary、details 和 proof refs",
};

// A real task list entry supplies worktree navigation and the Receipts tab's canonical Task ref.
const project = resolve(new URL("..", import.meta.url).pathname);
const taskPath = join(homedir(), ".local", "share", "collie", "tasks", "work-system-weaver-projects-collie.json");
let taskList = { version: 1, folder: project, kind: "repo", name: "collie",
  slug: "work-system-weaver-projects-collie", next: 1000, prefix: "COLLIE", tasks: [] };
try { taskList = { ...taskList, ...JSON.parse(readFileSync(taskPath, "utf8")) }; } catch {}
const seedRef = `${taskList.prefix ?? "COLLIE"}-999`;
for (const item of [reviewReceipt, artifactReceipt]) item.task = { ...item.task, id: seedRef };
taskList.tasks = (taskList.tasks ?? []).filter((task) => task.id !== 999 && !String(task.title ?? "").includes("【UI测试】"));
const seedTask = {
  id: 999, key: `${taskList.slug}#999`, ref: seedRef, title: "【UI测试】交付凭据", prompt: "Seed ticket for the Receipts tab.",
  state: "ready", space: "collie", created_at: Date.now(), agents: [], depends_on: [], done_by: null,
  base: "main", base_set: false, started_at: Date.now(),
  worktree: project, branch: "main", start: "HEAD",
  summary: "Seed receipt ready", details: "Seeded for the Receipts tab.",
  ready_at: Date.now(), proof: { id: "seed-proof-0001", title: "【UI测试】交付凭据 · Proof" },
};
taskList.tasks.push(seedTask);

const task = (ref, state, extra = {}) => ({
  ref, title: `【UI测试】${ref}`, space: "collie", state, created_at: at,
  started_at: state === "todo" ? null : at, ready_at: state === "ready" ? at : null,
  done_at: state === "done" ? "2026-11-16T11:00:00Z" : null, ...extra,
});
const request = (id, kind, prompt, extra = {}) => ({
  request_id: id, kind, space: "collie", prompt, context_ref: null, task_ref: null,
  receipt_ref: null, action_ref: null, supersedes_ref: null, created_at: at, created_by: "coordinator", ...extra,
});
const tasks = [
  seedTask,
  task("UI-TODO", "todo", { title: "【UI测试】Todo：等待执行", depends_on: ["COLLIE-998"] }),
  task("UI-WORKING", "running", { title: "【UI测试】Working：build" }),
  task("UI-REVIEW", "running", { title: "【UI测试】Working：review", live: [{ address: "ui-reviewer", role: "reviewer", status: "working" }] }),
  task("UI-DONE", "done", { title: "【UI测试】Settled：已完成" }),
  task("UI-PENDING-DONE", "done", { title: "【UI测试】pending Request 优先于 done" }),
];
const requests = [
  request("req_uitest001", "question", "【UI测试】需要选择发布策略"),
  request("req_uitest006", "approval", "【UI测试】是否授权合并？", { action_ref: "dc_uitest006:0" }),
  request("req_uitest010", "question", "【UI测试】完成后仍需回答的问题", { task_ref: "UI-PENDING-DONE" }),
];

// One artifact, published to this folder and attached to the seed task. Old UI seeds are removed
// first so repeating the script doesn't pile up versions.
const collie = join(project, "bin", "collie");
const artifact = (args, options = {}) => execFileSync(collie, ["artifact", ...args], options);
const listed = JSON.parse(artifact(["list", "--folder", project, "--json"], { encoding: "utf8" }));
for (const item of listed.artifacts ?? []) {
  if (String(item.title).includes("【UI测试】")) artifact(["rm", item.id, "--json"], { stdio: "ignore" });
}
const recipeDir = mkdtempSync(join(homedir(), ".config", "alma", "scratch", "collie-art-"));
let published;
try {
  mkdirSync(recipeDir, { recursive: true });
  writeFileSync(join(recipeDir, "recipe.json"), JSON.stringify({
    recipe: 1,
    blocks: [
      { type: "text", md: "Seed proof for the Receipts tab. It renders in the existing evidence viewer." },
      { type: "table", columns: ["What", { label: "Value", align: "right" }], rows: [["Tests", "Passed"], ["Files", "2"]] },
    ],
  }, null, 2));
  published = JSON.parse(artifact(["publish", recipeDir, "--title", "【UI测试】交付凭据 · Proof", "--folder", project, "--task", seedRef, "--json"], { encoding: "utf8" }));
} finally {
  rmSync(recipeDir, { recursive: true, force: true });
}
const proof = { id: published.id, title: published.title };
seedTask.proof = proof;
reviewReceipt.proof = { ...reviewReceipt.proof, ...proof, refs: [`artifact:${published.id}`, "cmd:npm test", "mods/collie-inbox/main.js"] };
artifactReceipt.proof = { ...reviewReceipt.proof };
mkdirSync(join(homedir(), ".local", "share", "collie", "tasks"), { recursive: true });
writeFileSync(taskPath, JSON.stringify(taskList, null, 2), { mode: 0o600 });

const uiRefs = new Set(tasks.map((item) => item.ref));
const withoutFixtures = (queue.tasks ?? []).filter((item) => !uiRefs.has(item.ref) && !String(item.ref ?? "").startsWith("TEST-"));
const withoutRequests = (queue.requests ?? []).filter((item) => !String(item.request_id ?? "").startsWith("req_uitest"));
const decisions = (queue.decisions ?? []).filter((item) => !String(item.id ?? "").startsWith("dc_uitest"));
mkdirSync(state, { recursive: true });
writeFileSync(queuePath, JSON.stringify({
  tasks: [...withoutFixtures, ...tasks], decisions, requests: [...withoutRequests, ...requests],
}, null, 2), { mode: 0o600 });
mkdirSync(join(state, "receipts"), { recursive: true });
writeFileSync(join(state, "receipts", `${reviewReceipt.id}.json`), JSON.stringify(reviewReceipt, null, 2), { mode: 0o600 });
writeFileSync(join(state, "receipts", `${artifactReceipt.id}.json`), JSON.stringify(artifactReceipt, null, 2), { mode: 0o600 });

// The native UI reads this transport instead of a live service, so its projection cannot
// discard the synthetic Tasks and Requests while regenerating queue.json from the Ledger.
const inboxStub = join(state, "collie-inbox-stub");
writeFileSync(inboxStub, `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const queue = JSON.parse(readFileSync(${JSON.stringify(queuePath)}, "utf8"));
const taskGroup = JSON.parse(readFileSync(${JSON.stringify(taskPath)}, "utf8"));
const output = {
  tasks: queue.tasks,
  decisions: queue.decisions,
  requests: queue.requests,
  task_groups: [taskGroup],
  receipts: ${JSON.stringify([reviewReceipt, artifactReceipt])},
  deliveries: [],
  decision_history: queue.decisions,
  replies: [],
};
console.log(JSON.stringify(output));
`, { mode: 0o600 });
chmodSync(inboxStub, 0o755);
console.log(`Preview with: HERDR_APP_HOME=${join(homedir(), ".config", "herdr-app")} COLLIE_INBOX_CLI=${inboxStub} herdr-app`);
console.log(`Seeded ${tasks.length} UI Tasks and ${requests.length} pending Requests into ${queuePath}`);
