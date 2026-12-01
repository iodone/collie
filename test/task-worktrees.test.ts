import { describe, expect, test } from "bun:test";
import { taskWorktrees } from "../core/task-worktrees.js";

describe("Space Task worktrees", () => {
  test("projects only live worktrees owned by the Space, sorted by ref", () => {
    const groups = [{
      folder: "/repo",
      tasks: [
        { ref: "COLL-2", space: "sp", state: "running", worktree: "/wt/2" },
        { ref: "COLL-1", space: "sp", state: "ready", worktree: "/wt/1" },
        { ref: "COLL-3", space: "sp", state: "done", worktree: "/wt/3" },
        { ref: "COLL-4", space: "other", state: "running", worktree: "/wt/4" },
        { ref: "COLL-5", state: "running", worktree: null },
      ],
    }];
    expect(taskWorktrees(groups, { id: "sp", folder: "/repo", machine: null }).map((task) => task.ref))
      .toEqual(["COLL-1", "COLL-2"]);
  });

  test("Tasks without a space label are not assigned by folder guessing", () => {
    const groups = [{ folder: "/repo", machine: null, tasks: [{ ref: "COLL-1", state: "running", worktree: "/wt/1" }] }];
    expect(taskWorktrees(groups, { id: "sp", folder: "/repo", machine: null })).toHaveLength(0);
  });
});
