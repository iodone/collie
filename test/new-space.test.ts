import { describe, expect, test } from "bun:test";
import { INITIAL_WORKDIR, submitWorkdir } from "../mods/collie-space/workdir.js";
import { isWorktreePath } from "../mods/collie-tabs/core/paths.js";

describe("New space workdir", () => {
  test("initial value is blank instead of cwd", () => {
    expect(INITIAL_WORKDIR).toBe("");
  });

  test("empty folder runs no command and creates nothing", async () => {
    let called = false;
    const result = await submitWorkdir("", {
      exists: async () => { called = true; return true; },
      submit: async () => { called = true; },
    });
    expect(result.error).toBe("Choose a folder.");
    expect(called).toBe(false);
  });

  test("missing folder fails without submitting or creating a directory", async () => {
    let submitted = false;
    const result = await submitWorkdir("/missing", {
      exists: async () => false,
      submit: async () => { submitted = true; },
    });
    expect(result.error).toBe("Folder doesn't exist: /missing");
    expect(submitted).toBe(false);
  });

  test("existing folder submits exactly the selected path", async () => {
    let folder = null;
    const result = await submitWorkdir("/repo", {
      exists: async () => true,
      submit: async (selected) => { folder = selected; },
    });
    expect(result).toEqual({ ok: true });
    expect(folder).toBe("/repo");
  });

  test("recommendations exclude both Herdr and Collie task worktrees", () => {
    expect(isWorktreePath("/home/u/.herdr/worktrees/repo/task-1")).toBe(true);
    expect(isWorktreePath("/home/u/.local/share/collie/worktrees/collie/task-1")).toBe(true);
    expect(isWorktreePath("/home/u/work/repo")).toBe(false);
  });
});
