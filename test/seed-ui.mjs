import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const state = process.argv[2] ?? join(homedir(), ".local", "state", "collie");
const base = JSON.parse(readFileSync(new URL("../protocol/fixtures/decision.json", import.meta.url), "utf8"));
const receipt = JSON.parse(readFileSync(new URL("../protocol/fixtures/receipt.json", import.meta.url), "utf8"));
const queuePath = join(state, "queue.json");
let decisions = [];
try { decisions = JSON.parse(readFileSync(queuePath, "utf8")).decisions ?? []; } catch {}
const ticket = (id, state, taskRef, card = null, run = {}) => ({
  ...base, id, key: `ui:${id}`, state, why: `【UI 测试】${card?.question ?? "统一 Work 工作流"}`,
  run: { ...base.run, task_ref: taskRef, ...run },
  card,
});
const waitingCard = (kind, question) => ({
  kind, question, options: ["accept", "rework", "drop", "later"], state: "open",
  created_at: "2026-11-16T10:00:00Z", acked_at: null, answer: null, snooze_until: null, closed_at: null,
});
const reviewReceipt = {
  ...receipt,
  id: "rc_uitest01",
  decision_ref: "dc_uitest003",
  summary: "【UI 测试】双循环 Ticket 详情已准备好",
  details: "- 统一 Decision 与 Task 视图\n- 展示变更、检查和 Proof\n- 在 Inbox 内完成 Review",
  proof: {
    id: "seed-proof-0001",
    title: "【UI测试】交付凭据 · Proof",
    refs: ["commit:ef57b5e", "cmd:npm test", "mods/collie-inbox/main.js"],
    text: "Ticket detail proof rendered",
  },
};
const review = ticket("dc_uitest003", "waiting", "COLLIE-999", waitingCard("accept", "【UI 测试】接受这次交付吗？"));
reviewReceipt.task = { ...reviewReceipt.task, id: "COLLIE-999" };
review.receipt_ref = reviewReceipt.id;
review.human_boundary = { form: "card", chat_injection: false };
const artifactReceipt = {
  ...reviewReceipt,
  id: "rc_uitest02",
  decision_ref: "dc_uitest009",
  summary: "【UI测试】Receipt 已准备好",
  details: "- Receipts tab 显示每次 ready 的交付回执\n- 点击 Receipt 查看 summary、details 和 proof refs",
};
artifactReceipt.task = { ...artifactReceipt.task, id: "COLLIE-999" };
const artifacts = ticket("dc_uitest009", "waiting", "COLLIE-999", waitingCard("question", "【UI测试】查看这次交付的产物吗？"));
artifacts.receipt_ref = artifactReceipt.id;
artifacts.human_boundary = { form: "card", chat_injection: false };
const fixtures = [
  // Needs you：问题、验收、失败卡
  ticket("dc_uitest001", "waiting", null, waitingCard("question", "【UI 测试】需要选择发布策略")),
  review,
  ticket("dc_uitest006", "waiting", null, { ...waitingCard("alert", "【UI 测试】任务失败了，要重试吗？"), options: ["accept", "drop", "later"] }),
  artifacts,
  // Todo：还没有 agent 在跑
  ticket("dc_uitest005", "open", null),
  // Working：build 与 review 两种 kind
  ticket("dc_uitest002", "open", "TEST-WORKING", null, { kind: "build" }),
  ticket("dc_uitest007", "open", "TEST-REVIEW", null, { kind: "review" }),
  // Settled：两种 outcome
  { ...ticket("dc_uitest004", "settled", "TEST-DONE"), settled: { at: "2026-11-16T11:00:00Z", by: "human", outcome: "accepted" } },
  { ...ticket("dc_uitest008", "settled", "TEST-DROPPED"), settled: { at: "2026-11-16T12:00:00Z", by: "human", outcome: "dropped" } },
];
// A real task list entry, so the ticket can navigate to its worktree and the Receipts tab can
// list seeded delivery records. It lives beside the person's other task lists under ~/.local/share/collie/tasks.
const project = resolve(new URL("..", import.meta.url).pathname);
const taskPath = join(homedir(), ".local", "share", "collie", "tasks", "work-system-weaver-projects-collie.json");
let taskList = { version: 1, folder: project, kind: "repo", name: "collie",
  slug: "work-system-weaver-projects-collie", next: 1000, prefix: "COLLIE", tasks: [] };
try { taskList = { ...taskList, ...JSON.parse(readFileSync(taskPath, "utf8")) }; } catch {}
const seedRef = `${taskList.prefix ?? "COLLIE"}-999`;
for (const item of [review, artifacts]) item.run.task_ref = seedRef;
for (const item of [reviewReceipt, artifactReceipt]) item.task.id = seedRef;
taskList.tasks = (taskList.tasks ?? []).filter((task) => task.id !== 999 && !String(task.title ?? "").includes("【UI测试】"));
const seedTask = {
  id: 999, key: `${taskList.slug}#999`, ref: seedRef, title: "【UI测试】交付凭据", prompt: "Seed ticket for the Receipts tab.",
  state: "ready", created_at: Date.now(), agents: [], depends_on: [], done_by: null,
  base: "main", base_set: false, started_at: Date.now(),
  worktree: project, branch: "main", start: "HEAD",
  summary: "Seed receipt ready", details: "Seeded for the Receipts tab.",
  ready_at: Date.now(), proof: { id: "seed-proof-0001", title: "【UI测试】交付凭据 · Proof" },
};
taskList.tasks.push(seedTask);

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

const withoutFixtures = decisions.filter((item) => !item.id.startsWith("dc_uitest"));
writeFileSync(queuePath, JSON.stringify({ decisions: [...withoutFixtures, ...fixtures] }, null, 2), { mode: 0o600 });
mkdirSync(join(state, "receipts"), { recursive: true });
writeFileSync(join(state, "receipts", `${reviewReceipt.id}.json`), JSON.stringify(reviewReceipt, null, 2), { mode: 0o600 });
writeFileSync(join(state, "receipts", `${artifactReceipt.id}.json`), JSON.stringify(artifactReceipt, null, 2), { mode: 0o600 });
console.log(`Seeded ${fixtures.length} UI tickets into ${queuePath}`);
