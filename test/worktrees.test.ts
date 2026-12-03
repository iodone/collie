import { describe, expect, test } from "bun:test";
import { parseWorktreeList, mountedWorktrees, removeWorktrees } from "../core/worktrees.js";
import { spacePlace, resolveWorktreeLocation, worktreeKey } from "../core/worktree-context.js";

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

  test("checks every worktree before removing any and reports all removal failures", async () => {
    const records = parseWorktreeList(porcelain);
    const calls: string[] = [];
    await expect(removeWorktrees(records, async (record: any) => {
      calls.push(`${record.remove ? "remove" : "check"}:${record.path}`);
      return record.path === "/wt/manual" && !record.remove ? { error: new Error("dirty") } : {};
    })).rejects.toThrow("dirty");
    expect(calls).toEqual(["check:/wt/task", "check:/wt/manual", "check:/wt/done"]);

    await expect(removeWorktrees(records.slice(0, 3), async (record: any) => record.remove
      ? { error: new Error("busy") } : {})).rejects.toThrow("/wt/task: busy\n/wt/manual: busy");
  });

  test("a failed worktree listing cannot silently skip cleanup", async () => {
    const source = `
      mock.module("herdr", () => ({
        props: () => ({ space: { name: "Repo", folder: "/repo", machine: null } }), exec: async () => ({ code: 1, stderr: "cannot inspect", stdout: "" }),
        run: () => { throw new Error("must not close"); }, closeOverlay: () => {}, theme: () => ({}), settings: () => ({}), appHome: () => "/app", notify: () => {}, spaces: () => [],
      }));
      mock.module("gpui-kit", () => ({ View: class {}, div: () => ({}), svg: () => ({}) }));
      mock.module("gpui-base", () => ({ v_flex: () => ({}), h_flex: () => ({}) }));
      const { default: CloseSpace } = await import(${JSON.stringify(`${import.meta.dir}/../mods/collie-close-space/main.js`)});
      try { await new CloseSpace().cleanup(); } catch (error) { console.log(error.message); }
    `;
    const result = Bun.spawnSync(["bun", "--eval", `import { mock } from "bun:test";\n${source}`], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe("cannot inspect");
  });
});

describe("shared worktree context", () => {
  const space = { id: "s1", folder: "/repo/main", machine: null, tabs: [{ id: "tab1" }, { id: "tab2" }] };
  const panes = [{ pane: "p1", tab: "tab2", cwd: "/repo/focused" }];

  test("uses the first live Space pane, then its creation folder", () => {
    expect(spacePlace(space, [{ pane: "p0", tab: "other", cwd: "/other" }, ...panes])).toBe("/repo/focused");
    expect(spacePlace(space, [])).toBe("/repo/main");
    expect(spacePlace(null, panes)).toBeNull();
  });

  test("selectedWorktree wins over focused pane and has one stable key", () => {
    const location = resolveWorktreeLocation({ space, focus: { pane: "p1" }, panes, selected: { path: "/repo/task" } });
    expect(location).toMatchObject({ cwd: "/repo/task", on: null });
    expect(worktreeKey(location)).toBe(worktreeKey(resolveWorktreeLocation({ space, focus: { pane: "p1" }, panes, selected: { path: "/repo/task" } })));
  });

  test("falls back through focused pane, focused terminal, and Space folder", () => {
    expect(resolveWorktreeLocation({ space, focus: { pane: "p1" }, panes, selected: null }).cwd).toBe("/repo/focused");
    expect(resolveWorktreeLocation({ space, focus: { pane: null, terminal: "host/t1" }, panes: [], selected: null })).toMatchObject({ cwd: "/repo/main", on: "host" });
    expect(resolveWorktreeLocation({ space, focus: null, panes: [], selected: null }).cwd).toBe("/repo/main");
    expect(resolveWorktreeLocation({ space: null, focus: null, panes: [], selected: null })).toMatchObject({ cwd: undefined, on: null });
  });
});
