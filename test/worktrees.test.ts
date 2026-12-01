import { describe, expect, test } from "bun:test";
import { parseWorktreeList, mountedWorktrees } from "../core/worktrees.js";

const porcelain = `worktree /repo
HEAD aaaa
branch refs/heads/main

worktree /wt/task
HEAD bbbb
branch refs/heads/task-1

worktree /wt/manual
HEAD cccc
branch refs/heads/manual

worktree /wt/done
HEAD dddd
branch refs/heads/done
`;

describe("mounted git worktrees", () => {
  test("parses real git porcelain records", () => {
    expect(parseWorktreeList(porcelain)).toHaveLength(4);
    expect(parseWorktreeList(porcelain)[1]).toMatchObject({ path: "/wt/task", branch: "task-1" });
  });

  test("mounts Task and manual worktrees together and hides done Task leftovers", () => {
    const records = parseWorktreeList(porcelain);
    const groups = [{ tasks: [
      { ref: "COLL-1", title: "Task worktree", state: "running", worktree: "/wt/task" },
      { ref: "COLL-2", title: "Done worktree", state: "done", worktree: "/wt/done" },
    ] }];
    const rows = mountedWorktrees(records, groups);
    expect(rows.map((row) => row.path)).toEqual(["/wt/task", "/wt/manual"]);
    expect(rows[0].task.ref).toBe("COLL-1");
    expect(rows[1].task).toBeNull();
  });

  test("hides git prunable records whose directories are gone", () => {
    const stale = porcelain + "\nworktree /wt/stale\nHEAD eeee\nbranch refs/heads/stale\nprunable gitdir file points to non-existent location\n";
    const rows = mountedWorktrees(parseWorktreeList(stale), []);
    expect(rows.some((row) => row.path === "/wt/stale")).toBe(false);
  });
});
