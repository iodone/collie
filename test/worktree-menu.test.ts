import { expect, test } from "bun:test";

test("opening a worktree from its menu selects the same checkout as Files", async () => {
  const source = `
    const state = { shared: {}, commands: [] };
    mock.module("herdr", () => ({
      run: (command, args) => state.commands.push([command, args]),
      props: () => ({ tab: "worktree", target: { space: { id: "space-1", name: "Space", folder: "/repo" }, worktree: { path: "/repo/worktree", branch: "branch", repo: "actual-repo" } } }),
      closeOverlay: () => {}, openOverlay: () => {}, theme: () => ({}), keys: () => [], terminals: () => [], spaces: () => [], panes: () => [],
      exec: async () => ({ code: 0, stdout: "" }), setShared: (key, value) => { state.shared[key] = value; }, shared: (key) => state.shared[key], focused: () => null,
    }));
    mock.module("gpui-kit", () => ({ View: class {}, div: () => ({}), svg: () => ({}) }));
    mock.module("gpui-base", () => ({ Input: { new: () => ({}) },
  TextView: { html: (id, html) => ({ id, text: String(html).replace(/<[^>]*>/g, "") }), markdown: (id, md) => ({ id, text: md }) }, v_flex: () => ({}), h_flex: () => ({}) }));
    const { default: SpaceMenu } = await import(${JSON.stringify(`${import.meta.dir}/../mods/collie-space-menu/main.js`)});
    new SpaceMenu().choose(1);
    console.log(JSON.stringify(state));
  `;
  const result = Bun.spawnSync(["bun", "--eval", `import { mock } from "bun:test";\n${source}`], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const state = JSON.parse(result.stdout.toString());
  expect(state.shared["collie.space.worktree"]["space-1"].path).toBe("/repo/worktree");
  expect(state.shared["collie.space.worktree"]["space-1"].repo).toBe("actual-repo");
  expect(state.commands).toContainEqual(["layout.select", { stack: "panel-body", child: "files" }]);
  expect(state.commands).toContainEqual(["tab.new", { space: "space-1", folder: "/repo/worktree", name: "branch" }]);
});
