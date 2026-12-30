import { describe, expect, mock, test } from "bun:test";

const reads = new Map();
globalThis.fetch = async (url) => {
  const file = new URL(url).searchParams.get("file") ?? "";
  const entry = reads.get(file);
  const text = entry ? await entry.promise : null;
  return { ok: true, json: async () => ({ text }) };
};
const noop = () => {};
let knownAgentsImpl = async () => [];
mock.module("herdr", () => ({
  appHome: () => "/app", closeOverlay: noop, exec: async () => ({ code: 0, stdout: "" }), home: () => "/home",
  props: () => ({}), readTextFile: async (path) => reads.get(path)?.promise ?? null,
  spaces: () => [], theme: () => ({}), writeTextFile: async () => {},
  knownAgents: (...args) => knownAgentsImpl(...args), openOverlay: noop, shared: () => null,
  hc: async () => ({ code: 0, stdout: "{}", stderr: "" }),
  settings: () => ({}), notify: noop,
}));
mock.module("gpui-kit", () => ({ View: class {}, div: noop, svg: noop, image: noop }));
mock.module("gpui-base", () => ({
  v_flex: noop, h_flex: noop, Scrollbar: noop, InputState: class {}, Input: noop,
  TextareaState: class {}, Textarea: noop,
  // The page's text is selectable and its example is a read-only editor; this test only imports it.
  TextView: { html: () => ({ selectable: () => ({ text_size: () => ({ font_family: () => ({}) }) }) }), markdown: () => ({ selectable: () => ({ text_size: () => ({}) }) }) },
  EditorState: { new: () => ({ value: () => "", set_value: noop, release: () => true }) },
  Editor: { new: noop },
}));

const { default: InboxSettings } = await import("../main.js");
const { choiceFor } = await import("../lib/model-choice.js");
const { parseDefaults, menuFor } = await import("../core/agents.js");
const { AGENT_KEYS, choicesFrom } = await import("../core/settings.js");
const { loadChoices } = await import("../lib/settings.js");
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

  test("Assistant and Role selections save to their own profiles", () => {
    const settings = Object.create(InboxSettings.prototype);
    const saves = [];
    Object.assign(settings, {
      modelSigs: new Map(),
      assistantCoord: { sel: { agent: "codex", model: "gpt-5", effort: "xhigh", fast: true, perm: "full" } },
      runnerCoords: new Map([["reviewer", { sel: { agent: "claude", model: "sonnet", effort: "high", fast: false, perm: "manual" } }]]),
      saveAssistant: (patch) => saves.push(["assistant", patch]),
      saveRole: (role, patch) => saves.push([role, patch]),
    });
    settings.syncModelChoices({});
    expect(saves).toEqual([
      ["assistant", { model: "gpt-5" }],
      ["reviewer", { model: "sonnet" }],
    ]);
    expect(settings.assistantCoord.sel).toMatchObject({ effort: "xhigh", fast: true, perm: "full" });
  });
});

describe("omp and pi choices", () => {
  test("Settings offers all four agents and their permission defaults", () => {
    expect(AGENT_KEYS).toEqual(["claude", "codex", "omp", "pi"]);
    const dflt = { claude: { mode: "manual" }, codex: {}, omp: { mode: "yolo", perm: "full" }, pi: {} };
    const { menus, permDefault } = choicesFrom(dflt);
    expect(Object.keys(menus)).toEqual(["claude", "codex", "omp", "pi"]);
    expect(permDefault).toEqual({ claude: "manual", codex: "auto", omp: "full", pi: null });
    expect(menuFor("omp", {}).perms.map((perm) => perm.id)).toEqual(["manual", "auto", "full"]);
    expect(menuFor("pi", {}).perms).toEqual([]);
  });

  test("a failed agent probe keeps Claude Code and Codex, not omp and pi", async () => {
    knownAgentsImpl = async () => { throw new Error("probe failed"); };
    try {
      const data = await loadChoices();
      expect(data.installed).toEqual({ claude: true, codex: true, omp: false, pi: false });
    } finally {
      knownAgentsImpl = async () => [];
    }
  });

  test("omp and pi defaults map to their own model, effort and permissions", () => {
    expect(parseDefaults("omp", "model\tmagpie/mify/x\neffort\thigh\nmode\tyolo\n")).toMatchObject({
      model: "magpie/mify/x", effort: "high", mode: "yolo", perm: "full",
    });
    expect(parseDefaults("omp", "mode\twrite\n").perm).toBe("auto");
    expect(parseDefaults("omp", "mode\talways-ask\n").perm).toBe("manual");
    expect(parseDefaults("pi", "model\tmagpie/mify/x\neffort\toff\n")).toMatchObject({
      model: "magpie/mify/x", effort: "off", perm: null, fast: false,
    });
    expect(choicesFrom({ claude: {}, codex: {}, omp: { mode: "write" }, pi: {} }).permDefault.omp).toBe("auto");
  });
});
