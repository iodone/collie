import { beforeEach, describe, expect, mock, test } from "bun:test";

const state = {
  terminals: [] as any[],
  panes: [] as any[],
  slots: {} as Record<string, any>,
  commands: [] as string[],
  hc: [] as string[][],
  selected: [] as string[],
  config: null as any,
  tabProps: null as any,
};

const HERDR = {
  appHome: () => "/app",
  exec: async (file: string, args: string[]) => {
    if (file !== "herdr-app") return { code: 0, stdout: "", stderr: "" };
    const command = args[1];
    state.commands.push(command);
    if (command === "tab.new") state.tabProps = JSON.parse(args[args.indexOf("--props") + 1]);
    const out = command === "tab.new" ? { tab: "tab-new", pane: "pane-new" } : {};
    return { code: 0, stdout: JSON.stringify(out), stderr: "" };
  },
  hc: async (args: string[]) => { state.hc.push(args); return { code: 0, stdout: "{}", stderr: "" }; },
  run: (command: string, args: any) => { if (command === "tab.select") state.selected.push(args.id); },
  openOverlay: () => {},
  shared: (key: string) => key === "coordinator.slots" ? state.slots : {},
  setShared: (key: string, value: any) => { if (key === "coordinator.slots") state.slots = value; },
  home: () => "/home",
  machines: () => [{ name: null, layout: "ready" }],
  focused: () => null,
  readTextFile: async () => state.config ? JSON.stringify(state.config) : null,
  agents: () => [],
  panes: () => state.panes,
  terminals: () => state.terminals,
  spaces: () => [],
  settings: () => ({ dark: true }),
  theme: () => ({}),
  notify: () => {},
};

// bun's module mocks are process-wide and the first registration of a module wins for every
// file this process runs later. Naming only what coordinator.js imports leaves gpui-kit and
// gpui-base short for the mod tests that follow, so those fail with "Export named ... not
// found". Each mock therefore names every export any mod imports from it.
for (const [name, module] of [
  ["herdr", ["agents", "appHome", "closeOverlay", "exec", "focused", "hc", "home", "keys", "knownAgents",
    "layout", "machines", "nextCommand", "notify", "openOverlay", "panes", "pickFolder", "playSound",
    "props", "readTextFile", "run", "setAgentOrder", "setShared", "settings", "shared", "spaces",
    "terminals", "theme", "updates", "watchFolder", "window", "writeTextFile"]],
  ["gpui-kit", ["View", "div", "svg", "image"]],
  ["gpui-base", ["v_flex", "h_flex", "Scrollbar", "InputState", "Input", "TextareaState", "Textarea",
    "VirtualListScrollHandle", "TextView", "v_virtual_list"]],
] as const) {
  const stub = () => ({});
  // The explicit mocks above win: only the names they leave out get a stub.
  const own = name === "herdr" ? HERDR : {};
  mock.module(name, () => ({
    ...Object.fromEntries(module.map((key) => [key, key === "View" ? class {} : stub])),
    ...own,
  }));
}

// Test-only dynamic import: Herdr and GPUI mocks must be registered before module evaluation.
const { isCoordinator, openCoordinator } = await import("../mods/collie-tabs/coordinator.js");
const space = { id: "sp", active: true, folder: "/repo", tabs: [{ id: "tab-old" }] };

beforeEach(() => {
  state.terminals = [];
  state.panes = [{ pane: "pane-old", tab: "tab-old", mod: "collie-chat" }];
  state.slots = { old: { space: "sp", tab: "tab-old", pane: "pane-old", folder: "/repo" } };
  state.commands = [];
  state.hc = [];
  state.selected = [];
  state.config = null;
  state.tabProps = null;
});

describe("Coordinator reopen", () => {
  test("does not adopt a legacy Shepherdr coordinator", () => {
    expect(isCoordinator({ state: "live", template: "assistant", labels: {} })).toBe(false);
    expect(isCoordinator({ state: "live", template: "coordinator", labels: { "herdr.role": "coordinator" } })).toBe(true);
  });

  test("rebuilds an agentless old tab with current Coordinator props", async () => {
    await openCoordinator(space, true);
    expect(state.commands).toEqual(["tab.close", "tab.new", "tab.move"]);
    expect(state.slots.old).toBeUndefined();
    expect(Object.values(state.slots)[0]).toMatchObject({ tab: "tab-new", pane: "pane-new" });
    expect(state.selected).toEqual(["tab-new"]);
  });

  test("keeps an adopted live Coordinator and does not rebuild its tab", async () => {
    space.tabs = [];
    state.terminals = [{ address: "c1", state: "live", labels: {
      "herdr.role": "coordinator", "herdr.coordinator.space": "sp",
    } }];
    await openCoordinator(space, true);
    expect(state.commands).toEqual(["tab.new", "tab.move"]);
    expect(state.hc[0]).toEqual(["keep", "c1"]);
    expect(state.hc[1][0]).toBe("label");
    space.tabs = [{ id: "tab-old" }];
  });

  test("selects a healthy existing Coordinator without recreating it", async () => {
    state.terminals = [{ address: "c1", state: "live", labels: {
      "herdr.role": "coordinator", "herdr.tab": "tab-old",
    } }];
    await openCoordinator(space, true);
    expect(state.commands).toEqual([]);
    expect(state.selected).toEqual(["tab-old"]);
  });

  test("starts an interactive Coordinator with its configured CLI and model profile", async () => {
    state.config = { everywhere: { coordinator: {
      cli: "codex", model: "gpt-5", effort: "xhigh", fast: true, perm: "full",
    } } };
    await openCoordinator(space, true);
    expect(state.tabProps.settings).toMatchObject({
      agent: "codex", model: "gpt-5", effort: "xhigh", fast: true, perm: "full",
    });
  });

  test("leaves model and effort unset when the CLI should use its defaults", async () => {
    state.config = { everywhere: { coordinator: { cli: "codex" } } };
    await openCoordinator(space, true);
    expect(state.tabProps.settings).toMatchObject({ agent: "codex", model: null, effort: null, fast: false, perm: "auto" });
  });
});
