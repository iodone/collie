import { describe, expect, mock, test } from "bun:test";

// Closing a Space removes its worktrees, and a Space whose folder is not a repository has none:
// git's "not a git repository" must not make such a Space impossible to close.
const state = { space: null, calls: [], results: {} };

mock.module("herdr", () => ({
  props: () => ({ space: state.space, overlay: "ov" }),
  closeOverlay: () => {},
  exec: async (command, args) => {
    state.calls.push([command, ...args]);
    const key = args.filter((arg) => !arg.startsWith("-") && !arg.startsWith("/")).join(" ");
    return state.results[key] ?? { code: 0, stdout: "", stderr: "" };
  },
  run: () => {},
  theme: () => ({ popover: "#000", foreground: "#fff", muted: "#888", blocked: "#f00" }),
  // lib/ui.js asks for these; the dialog itself never uses them.
  settings: () => ({ dark: true }),
  notify: () => {},
  spaces: () => [],
}));

const element = () => {
  const value = { child(child) { this.kid = child; return this; } };
  return new Proxy(value, {
    get(target, name) {
      if (name in target) return target[name];
      if (name === "when") return (...args) => { if (args[1]) args[1](value); return value; };
      return () => value;
    },
  });
};
// Every building block the mod and lib/ui.js import, by name: bun resolves named exports
// statically, so a Proxy is not enough.
mock.module("gpui-kit", () => ({ View: class {}, div: element, svg: element }));
mock.module("gpui-base", () => ({ v_flex: element, h_flex: element, Input: class {}, TextView: class {} }));

const { default: CloseSpace } = await import("../main.js");
mock.restore();

const repo = (folder = "/repo") => ({ id: "sp1", name: "repo", folder, machine: null });
const view = () => new CloseSpace();

describe("closing a Space", () => {
  test("a folder that is not a git repository closes: there are no worktrees", async () => {
    state.space = { id: "sp2", name: "~", folder: "/Users/mi", machine: null };
    state.calls = [];
    state.results = {
      "worktree list": { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n" },
    };
    await view().cleanup();
    // Nothing was inspected or removed.
    expect(state.calls.map((call) => call.join(" "))).toEqual(["git -C /Users/mi worktree list --porcelain"]);
  });

  test("a Space with no folder closes", async () => {
    state.space = { id: "sp3", name: "none", folder: "", machine: null };
    state.calls = [];
    state.results = {};
    await view().cleanup();
    expect(state.calls).toEqual([]);
  });

  test("another git failure still stops the close", async () => {
    state.space = repo();
    state.calls = [];
    state.results = { "worktree list": { code: 128, stdout: "", stderr: "fatal: not a git repository: /repo/.git/worktrees\n" } };
    await expect(view().cleanup()).rejects.toThrow(/not a git repository: \/repo\/\.git\/worktrees/);
  });

  test("a repository's clean worktrees are inspected and removed", async () => {
    state.space = repo();
    state.calls = [];
    state.results = {
      "worktree list": {
        code: 0,
        stdout: "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo/.worktrees/x\nHEAD def\nbranch refs/heads/task-x\n",
        stderr: "",
      },
    };
    await view().cleanup();
    expect(state.calls.map((call) => call.join(" "))).toEqual([
      "git -C /repo worktree list --porcelain",
      "git -C /repo/.worktrees/x status --porcelain",
      "git -C /repo worktree remove /repo/.worktrees/x",
    ]);
  });

  test("a prunable worktree is pruned instead of inspected as a missing directory", async () => {
    state.space = repo();
    state.calls = [];
    state.results = {
      "worktree list": {
        code: 0,
        stdout: "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo/.worktrees/gone\nHEAD def\nbranch refs/heads/gone\nprunable gitdir file points to non-existent location\n",
        stderr: "",
      },
    };
    await view().cleanup();
    expect(state.calls.map((call) => call.join(" "))).toEqual([
      "git -C /repo worktree list --porcelain",
      "git -C /repo worktree prune",
    ]);
  });

  test("a worktree with uncommitted files stops the close", async () => {
    state.space = repo();
    state.calls = [];
    state.results = {
      "worktree list": {
        code: 0,
        stdout: "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo/.worktrees/x\nHEAD def\nbranch refs/heads/task-x\n",
        stderr: "",
      },
      status: { code: 0, stdout: " M main.js\n", stderr: "" },
    };
    await expect(view().cleanup()).rejects.toThrow(/uncommitted or untracked files/);
    // Nothing was removed.
    expect(state.calls.some((call) => call.includes("remove"))).toBe(false);
  });
});
