import { describe, expect, mock, test } from "bun:test";

const reads = new Map();
const noop = () => {};
mock.module("herdr", () => ({
  appHome: () => "/app", closeOverlay: noop, exec: async () => ({ code: 0, stdout: "" }), home: () => "/home",
  props: () => ({}), readTextFile: async (path) => reads.get(path)?.promise ?? null,
  spaces: () => [], theme: () => ({}), writeTextFile: async () => {},
  knownAgents: async () => [], openOverlay: noop, shared: () => null,
  hc: async () => ({ code: 0, stdout: "{}", stderr: "" }),
  settings: () => ({}), notify: noop,
}));
mock.module("gpui-kit", () => ({ View: class {}, div: noop, svg: noop, image: noop }));
mock.module("gpui-base", () => ({
  v_flex: noop, h_flex: noop, Scrollbar: noop, InputState: class {}, Input: noop,
  TextareaState: class {}, Textarea: noop,
}));

const { default: InboxSettings } = await import("../main.js");
const { choiceFor } = await import("../lib/model-choice.js");
const { mergeCoordinator } = await import("../lib/inbox-settings.js");
const { mergeRole } = await import("../lib/inbox-settings.js");
const { parseDefaults, menuFor } = await import("../core/agents.js");
mock.restore();

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

describe("definition selection", () => {
  test("a slow previous file cannot replace the latest Role or Playbook selection", async () => {
    const slow = deferred();
    const fast = deferred();
    reads.set("/roles/slow.md", slow);
    reads.set("/playbooks/current.md", fast);
    const settings = Object.create(InboxSettings.prototype);
    Object.assign(settings, {
      picks: {}, menu: "roles", definitionError: null, doc: null,
      fileEditor: { set_value: noop }, fileNameInput: { set_value: noop },
      roles: [{ name: "slow", file: "/roles/slow.md" }], playbooks: [],
      syncRunner: noop,
    });
    const jobs = [];
    const cx = { notify: noop, spawn: (fn) => { const job = fn(cx); jobs.push(job); return job; } };

    settings.openDefinition("roles", "/roles/slow.md", cx);
    settings.openDefinition("playbooks", "/playbooks/current.md", cx);
    fast.resolve("playbook body");
    await jobs[1];
    slow.resolve("role body");
    await jobs[0];

    expect(settings.doc).toMatchObject({ kind: "playbooks", file: "/playbooks/current.md", original: "playbook body" });
    expect(settings.picks.playbooks).toBe("/playbooks/current.md");
    expect(settings.viewTab).toBe("prompt");
  });
});

describe("model choices", () => {
  const data = {
    menus: {
      claude: { models: [{ id: "sonnet", efforts: ["low", "high"], defaultEffort: "high" }] },
      codex: { models: [{ id: "gpt-5", efforts: ["low", "xhigh"], defaultEffort: "low" }] },
    },
    defaults: { agent: "claude", model: "sonnet", effort: "high" },
    permDefault: { claude: "manual", codex: "auto" },
  };

  test("saved profiles become complete model-menu selections", () => {
    expect(choiceFor({ cli: "codex", model: "gpt-5", effort: "xhigh", fast: true, perm: "full" }, data))
      .toEqual({ agent: "codex", model: "gpt-5", effort: "xhigh", fast: true, perm: "full" });
    expect(choiceFor({ agent: "codex" }, data))
      .toEqual({ agent: "codex", model: "gpt-5", effort: "low", fast: false, perm: "auto" });
  });

  test("Claude and Codex menus include actual provider models", () => {
    const models = JSON.stringify({ models: [{
      slug: "mify/moonshot/kimi-k3.1-pro", display_name: "moonshot/kimi-k3.1-pro · Mify", visibility: "list",
      default_reasoning_level: "high", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }], service_tiers: [],
    }] });
    const dflt = parseDefaults("claude", `models\t${models}\n`);
    expect(menuFor("claude", dflt).models.at(-1)).toMatchObject({
      id: "mify/moonshot/kimi-k3.1-pro", name: "moonshot/kimi-k3.1-pro · Mify", efforts: ["low", "high"], defaultEffort: "high",
    });
    expect(menuFor("codex", dflt).models[0]).toMatchObject({
      id: "mify/moonshot/kimi-k3.1-pro", name: "moonshot/kimi-k3.1-pro · Mify", efforts: ["low", "high"], defaultEffort: "high",
    });
  });

  test("Coordinator can use model-default effort and persist speed", () => {
    const next = mergeCoordinator({ everywhere: { coordinator: { effort: "high" } } }, {
      cli: "codex", effort: null, fast: true, perm: "full",
    });
    expect(next.everywhere.coordinator).toEqual({ cli: "codex", fast: true, perm: "full" });
  });

  test("role runners and the Coordinator runner are written at their own layer", () => {
    // No space: Everywhere's role layer, and the other layers are untouched.
    const everywhere = mergeRole({ spaces: { alpha: { roles: { driver: { agent: "codex" } } } } }, "reviewer", { model: "sonnet" });
    expect(everywhere.everywhere.roles).toEqual({ reviewer: { model: "sonnet" } });
    expect(everywhere.spaces.alpha.roles.driver).toEqual({ agent: "codex" });
    // A space: that Space's own layer.
    const space = mergeRole({ everywhere: { roles: { reviewer: { model: "sonnet" } } } }, "reviewer", { model: "opus" }, "alpha");
    expect(space.everywhere.roles.reviewer).toEqual({ model: "sonnet" });
    expect(space.spaces.alpha.roles.reviewer).toEqual({ model: "opus" });
    // Clearing the last field removes the role, so it inherits again.
    const cleared = mergeRole({ spaces: { alpha: { roles: { reviewer: { model: "opus" } } } } }, "reviewer", { model: "" }, "alpha");
    expect(cleared.spaces).toBeUndefined();
    // The Coordinator runner goes to coordinator.json's Space layer.
    const coordinator = mergeCoordinator({ everywhere: { coordinator: { cli: "claude" } } }, { model: "sonnet" }, "alpha");
    expect(coordinator.everywhere.coordinator).toEqual({ cli: "claude" });
    expect(coordinator.spaces.alpha.coordinator).toEqual({ model: "sonnet" });
  });

  test("Coordinator and Role selections save to their own profiles", () => {
    const settings = Object.create(InboxSettings.prototype);
    const saves = [];
    Object.assign(settings, {
      modelSigs: new Map(),
      coordinatorCoord: { sel: { agent: "codex", model: "gpt-5", effort: "xhigh", fast: true, perm: "full" } },
      runnerCoords: new Map([["reviewer", { sel: { agent: "claude", model: "sonnet", effort: "high", fast: false, perm: "manual" } }]]),
      saveCoordinator: (patch) => saves.push(["coordinator", patch]),
      saveRole: (role, patch) => saves.push([role, patch]),
    });
    settings.syncModelChoices({});
    expect(saves).toEqual([
      ["coordinator", { model: "gpt-5" }],
      ["reviewer", { model: "sonnet" }],
    ]);
    expect(settings.coordinatorCoord.sel).toMatchObject({ effort: "xhigh", fast: true, perm: "full" });
  });

  test("configuration writes are serialized per file", async () => {
    const settings = Object.create(InboxSettings.prototype);
    const order = [];
    settings.saveQueues = {};
    let release;
    const first = () => new Promise((done) => {
      order.push("first:start");
      release = () => { order.push("first:end"); done(); };
    });
    const cx = { notify: noop, timer: { after: noop }, spawn: async (fn) => fn(cx) };
    settings.queueSave("tasks", first, cx);
    settings.queueSave("tasks", async () => { order.push("second:end"); }, cx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await settings.saveQueues.tasks;
    expect(order).toEqual(["first:start", "first:end", "second:end"]);
  });

  test("roles named like object properties get their own model selection", () => {
    const settings = Object.create(InboxSettings.prototype);
    Object.assign(settings, { modelData: data, taskCfg: {}, modelSigs: new Map(), runnerCoords: new Map() });
    const coord = settings.roleCoord("constructor");
    expect(coord.sel).toEqual({ agent: "claude", model: "sonnet", effort: "high", fast: false, perm: "manual" });
  });
});
