// A Task's terminals are its driver and the workers it launched. Which is which is the tree, not
// the role label: a sub-agent usually carries no role of its own, and read by label it becomes a
// second driver — no tab of its own, and the Driver tab it does open is taken back.
import { expect, test } from "bun:test";
import { taskAgents } from "../lib/inbox-queue.js";
import { taskAgentName } from "../core/role-names.js";

const TASK = "herdr.task";
const target = { key: { slug: "repo", id: 1 }, terminal: "t1", live: [], created_at: 1 };
const driver = { address: "t1", state: "live", parent: "a1", labels: { [TASK]: "repo#1" } };
const worker = { address: "t2", state: "live", parent: "t1", labels: { [TASK]: "repo#1" } };
const assistant = { address: "a1", state: "live", parent: null, labels: {} };
const terms = [driver, worker, assistant];

test("every terminal of the Task but its driver is a worker", () => {
  const agents = taskAgents(target, terms);
  expect(agents.map((agent) => agent.address)).toEqual(["t2"]);
  // The record keeps its own role; the tab names it a Worker.
  expect(agents[0].role).toBeUndefined();
});

test("a terminal the service reports with its parent is a worker too", () => {
  const live = [{ address: "t2", parent: "t1", status: "working" }];
  expect(taskAgents({ ...target, live }, terms)).toEqual([{ address: "t2", parent: "t1", status: "working" }]);
});

test("a sub-agent of the driver is named a worker, not a second driver", () => {
  expect(taskAgentName(driver, terms)).toBe("Driver");
  expect(taskAgentName(worker, terms)).toBe("Worker");
  // Without the tree the old answer stands: nothing says it is a sub-agent.
  expect(taskAgentName(worker)).toBe("Driver");
});
