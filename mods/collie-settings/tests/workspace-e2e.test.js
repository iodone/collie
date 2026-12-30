// The Workspace page against the real service, the way the window runs it: the page goes out
// through the client, which runs the installed `collie` on Herdr's bridge (a mod has no network of
// its own), and the test's service answers what the CLI would ask it.
import { afterAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../../../service/main.ts";

const root = new URL("../../..", import.meta.url).pathname;
const ruleset = await Bun.file(join(root, "protocol", "fixtures", "ruleset.json")).json();

// The page's world: a temp home whose `.local/state/collie` is the service's state dir, so the
// snapshot and the write queue are the files the page reads and writes.
const scratch = mkdtempSync(join(tmpdir(), "collie-settings-e2e-"));
const appHomePath = join(scratch, "home");
const stateDir = join(appHomePath, ".local", "state", "collie");
const configDir = join(scratch, "config");
// Every configuration file lives where the service expects it, so a write the page made itself
// would show up here.
const settingsPath = join(configDir, "settings.json");
const assistantPath = join(configDir, "assistant.json");
const sourcesPath = join(configDir, "sources.json");
mkdirSync(stateDir, { recursive: true });
mkdirSync(configDir, { recursive: true });

const SPACES = [
  { id: "alpha", name: "Alpha", folder: join(scratch, "alpha"), machine: null },
  { id: "beta", name: "Beta", folder: join(scratch, "beta"), machine: null },
  // A Space on another machine: read-only here, and the service refuses a write for it.
  { id: "gamma", name: "Gamma", folder: join(scratch, "gamma"), machine: "vm" },
];
const HEALTH = {
  at: 1796000000000, cores: 12, load: 10.6, cpu: 89,
  mem_total: 25769803776, mem_used: 15461882265, memory: 60, disk: 82,
  disks: [{ path: "home", pct: 82, free_gb: 82 }],
};

// Everywhere sets one Task key; another machine's rows exist in the file and must stay untouched.
writeFileSync(settingsPath, JSON.stringify({
  everywhere: { tasks: { max_running: 2 } },
  machines: { vm: { machine: { start_memory: 50 } } },
}, null, 2));

const POLL_ITEM = {
  iid: 187, title: "fix(dt): 工具结果带当前空间", state: "opened",
  web_url: "https://git.example.test/olap/miergo/-/merge_requests/187",
  created_at: "2026-12-01T10:00:00.000+08:00", updated_at: "2026-12-07T11:38:58.555+08:00",
};
let pollPage = async () => [POLL_ITEM];
const service = new CollieService({
  stateDir, configDir, ruleset, settingsPath, assistant: { settingsPath: assistantPath },
  agent: { run: async () => [] },
  // The Connections page's Poll now reads a source; here it reads a known object instead of the network.
  poll: { fetchItems: (url, headers) => pollPage(url, headers) },
  // A polled Event goes to a judgment; this page test is about the page, so the judgment is a stub
  // that asks a question instead of needing a configured Assistant runner.
  decide: async () => ({
    decision: null,
    request: { kind: "question", prompt: "这条事件需要怎么处理？", context_ref: null, task_ref: null, receipt_ref: null, action_ref: null, supersedes_ref: null },
    message: null,
  }),
  workspaces: Object.fromEntries(SPACES.map((space) => [space.id, { folder: space.folder }])),
  // The health is read in this process, not by a probe: here it answers with a known reading.
  machine: { health: () => HEALTH },
});
await service.refreshSettingsSnapshot();

// --- recording builders: every element is a serializable { tag, props, children, text } node ---
const NODE = Symbol("node");
function element(tag) {
  const data = { tag, props: {}, children: [], text: null };
  const api = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === NODE) return data;
      if (typeof prop === "symbol") return undefined;
      if (prop === "child") {
        return (item) => {
          if (item === null || item === undefined) return api;
          data.children.push(typeof item === "string" ? { tag: "#text", props: {}, children: [], text: item } : item[NODE]);
          return api;
        };
      }
      if (prop === "children") {
        return (items) => {
          for (const item of items ?? []) api.child(item);
          return api;
        };
      }
      if (prop === "when") return (cond, fn) => { if (cond) fn(api); return api; };
      if (prop === "hover") return (fn) => { fn(api); return api; };
      return (...args) => {
        data.props[prop] = args.length === 1 ? args[0] : args;
        return api;
      };
    },
  });
  return api;
}
// gpui refuses a state created while rendering ("InputState.new(...) cannot run during render"),
// which a mocked builder would happily allow: the factories here say so out loud.
let rendering = false;
const field = (value = "") => {
  let text = value;
  const listeners = {};
  return {
    new: () => {
      if (rendering) throw new Error("InputState.new(...) cannot run during render");
      return field();
    },
    set_value: (next) => { text = next; },
    value: () => text,
    content: () => ({ text }),
    on: (event, fn) => { listeners[event] = fn; },
    emit: (event, cx) => listeners[event]?.({}, cx),
  };
};

const inflight = new Set();
const track = (promise) => {
  inflight.add(promise);
  promise.finally(() => inflight.delete(promise)).catch(() => {});
  return promise;
};
const noop = () => {};
const execCalls = [];
/** What the installed `collie` would print for one call: the client runs it through the bridge,
 *  and this test's service answers what the CLI would ask it. */
async function answer(argv) {
  if (argv[0] !== "api") return { code: 0, stdout: "{}", stderr: "" };
  const route = argv[2] ?? "";
  const url = `http://127.0.0.1:8787${route}`;
  const bodyIndex = argv.indexOf("--body");
  if (route === "/v1/collaboration") {
    return { code: 0, stdout: JSON.stringify({ roles: [], playbooks: [] }), stderr: "" };
  }
  if (route === "/settings/snapshot") {
    return { code: 0, stdout: readFileSync(join(stateDir, "settings-snapshot.json"), "utf8"), stderr: "" };
  }
  try {
    const body = JSON.parse(bodyIndex === -1 ? "{}" : argv[bodyIndex + 1]);
    const payloads = Array.isArray(body) ? body : [body];
    for (const item of payloads) {
      posted.push(item);
      if (route === "/v1/secret") await service.writeSecret(item);
      else if (route === "/source/poll") await service.pollSources(item.name, {
        ...(item.since ? { since: item.since } : {}),
        ...(item.until ? { until: item.until } : {}),
      });
      else await service.writeWorkspaceSetting(item);
    }
    await service.refreshSettingsSnapshot();
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
  } catch (error) {
    // The CLI prints the service's own words; the client reads that as a refusal.
    return { code: 1, stdout: "", stderr: `error: ${error?.message ?? error}` };
  }
}

mock.module("herdr", () => ({
  appHome: () => appHomePath,
  home: () => appHomePath,
  closeOverlay: noop,
  openOverlay: noop,
  props: () => ({}),
  // The window's bridge: the client runs the installed `collie`, and this test's service answers.
  exec: async (command, args = []) => {
    execCalls.push([command, ...args]);
    return answer(args);
  },
  readTextFile: async (path) => {
    try { return readFileSync(path, "utf8"); } catch { return null; }
  },
  writeTextFile: async (path, text) => {
    mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    writeFileSync(path, text);
  },
  spaces: () => SPACES,
  theme: () => ({
    foreground: "#ffffff", muted: "#aaaaaa", dim: "#888888", border: "#333333", input: "#444444",
    background: "#111111", hover: "#222222", popover: "#1b1b1b", raised: "#2a2a2a",
    accent: "#7aa2f7", accent_foreground: "#000000", solid: "#ffffff", solid_foreground: "#000000",
    blocked: "#ff6369", ansi1: "#ff6369",
  }),
  settings: () => ({ dark: true }),
  notify: noop,
  knownAgents: async () => [
    { key: "claude", installed: true }, { key: "codex", installed: true },
    { key: "omp", installed: true }, { key: "pi", installed: true },
  ],
  shared: () => null,
  hc: async () => ({ code: 0, stdout: "{}", stderr: "" }),
}));
mock.module("gpui-kit", () => ({
  View: class {}, div: () => element("div"), svg: (path) => { const el = element("svg"); el[NODE].props.path = path; return el; },
  image: () => element("image"),
}));
const decodeHtml = (html) => String(html).replace(/<[^>]*>/g, "")
  .replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
mock.module("gpui-base", () => ({
  v_flex: () => element("v_flex"), h_flex: () => element("h_flex"),
  Scrollbar: { vertical: (id) => { const el = element("scrollbar"); el[NODE].props.id = id; return el; } },
  InputState: field(), TextareaState: field(),
  Input: { new: (state) => { const el = element("input"); el[NODE].props.state = state; return el; } },
  Textarea: { new: (state) => { const el = element("textarea"); el[NODE].props.state = state; return el; } },
  // Selectable text: the element carries the plain text, so the walk still sees it.
  TextView: {
    html: (id, html) => { const el = element("textview"); el[NODE].props.id = id; el[NODE].text = decodeHtml(html); return el; },
    markdown: (id, markdown) => { const el = element("textview"); el[NODE].props.id = id; el[NODE].text = markdown; return el; },
  },
  EditorState: {
    new: (options = {}) => {
      let value = options.value ?? "";
      return { value: () => value, set_value: (next) => { value = next; }, release: () => true };
    },
  },
  Editor: { new: (state) => { const el = element("editor"); el[NODE].props.state = state; return el; } },
}));

const { default: InboxSettings } = await import("../main.js");

// --- a page harness: the view, the context it schedules on, and tree helpers ---
const pending = [];
const copied = [];
const timers = [];
const cx = {
  write_to_clipboard: (text) => copied.push(text),
  focus_handle: () => ({ focus: noop }),
  spawn: (fn) => track(Promise.resolve().then(() => fn(cx))),
  notify: noop,
  stop_propagation: noop,
  timer: { after: (ms, fn) => { timers.push({ ms, fn }); } },
};
const view = new InboxSettings();
view.init({}, cx);
await settle();

async function settle() {
  for (let round = 0; round < 200; round += 1) {
    const batch = [...pending.splice(0), ...inflight];
    if (batch.length) {
      await Promise.allSettled(batch);
      await Bun.sleep(5);
      continue;
    }
    // Nothing tracked is not the same as nothing running: a read the page started without
    // registering it needs one macrotask to finish or to register. Waiting only for the tracked
    // set made this test depend on how many microtasks a read happens to take.
    await Bun.sleep(5);
    if (!pending.length && !inflight.size) return;
  }
  throw new Error("the page never settled");
}
const tree = () => {
  rendering = true;
  try {
    return view.render(cx)[NODE];
  } finally {
    rendering = false;
  }
};
function walk(node, visit) {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}
function byId(id, node = tree()) {
  let hit = null;
  walk(node, (item) => { if (!hit && item.props?.id === id) hit = item; });
  return hit;
}
function texts(node = tree()) {
  const out = [];
  walk(node, (item) => { if (item.text !== null && item.text !== undefined) out.push(item.text); });
  return out;
}
/** Two seconds after the last keystroke: the timers the page asked for, run when the test says so. */
async function fireTimers() {
  for (const timer of timers.splice(0)) await timer.fn(cx);
  await settle();
}

async function click(id) {
  const node = byId(id);
  if (!node) throw new Error(`no element #${id}`);
  await node.props.on_click({}, cx);
  await settle();
}

const posted = [];
const queued = () => posted;
const settings = () => JSON.parse(readFileSync(settingsPath, "utf8"));
/** What the service does on its tick: apply the queued write, refresh the snapshot; the page
 * then re-reads it. */
async function tick() {
  await service.refreshSettingsSnapshot();
  await view.loadWorkspace(cx);
  await view.loadMachines(cx);
  await settle();
}

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("Settings › Workspace", () => {
  test("the Spaces tab opens on the first item of its rail, and Task shows its four rows", async () => {
    await click("collie-settings-tab-workspace");
    // The tab opens on Incoming, the first item of the rail.
    expect(texts()).toContain("Incoming");
    const page = tree();
    expect(byId("collie-settings-incoming", page)).not.toBeNull();
    expect(byId("collie-settings-task", page)).not.toBeNull();
    expect(byId("collie-settings-notify", page)).not.toBeNull();
    expect(byId("collie-settings-machines", page)).not.toBeNull();

    await click("collie-settings-task");
    const shown = texts();
    expect(shown).toContain("Applies to");
    for (const label of ["Tasks at once", "Base branch", "Before you start", "Before you say ready"]) {
      expect(shown).toContain(label);
    }
    // Everywhere holds max_running; the other three come from the adapter's defaults.
    expect(shown).toContain("Set for Everywhere ·");
    expect(shown).toContain("Reset");
    expect(shown.filter((text) => text === "Inherited from Default")).toHaveLength(3);
    // The tree taken before the click was the Incoming page: the Task page's own tree is read here.
    expect(byId("ws-max_running-inc", tree())).not.toBeNull();
    expect(texts()).toContain("2");
    // The page read the snapshot through the client, and never through a `collie settings` command.
    expect(execCalls.some((call) => call[1] === "api" && call[2] === "GET" && call[3] === "/settings/snapshot")).toBe(true);
    expect(execCalls.filter((call) => call[1] === "settings")).toEqual([]);
  });

  test("picking a Space reads that scope, and the stepper queues a write the service applies", async () => {
    await click("collie-settings-task");
    await click("workspace-scope-pick");
    expect(byId("workspace-scope-alpha")).not.toBeNull();
    await click("workspace-scope-alpha");

    const shown = texts();
    expect(shown).toContain("Only this space, on This computer. What it doesn't set is inherited from Everywhere.");
    expect(shown).toContain("Inherited from Everywhere");
    expect(settings().spaces?.alpha?.tasks?.max_running).toBeUndefined();

    await click("ws-max_running-inc");
    expect(queued()).toEqual([{ layer: "space", space: "alpha", kind: "task", key: "max_running", value: 3 }]);
    // The post applies it at once: the value is in settings.json before the page re-reads.
    expect(settings().spaces?.alpha?.tasks?.max_running).toBe(3);
    await tick();
    expect(settings().spaces.alpha.tasks.max_running).toBe(3);
    expect(texts()).toContain("Set for this space ·");
  });

  test("the Notify page has two rows and its level reaches settings.json through the service", async () => {
    await click("collie-settings-notify");
    const shown = texts();
    expect(shown).toContain("Notify");
    expect(shown).toContain("Alerts on this device");
    expect(shown).toContain("What reaches you from this space's Assistant. Tasks always alert.");
    expect(shown).toContain("Off: this device gets no alerts.");
    expect(shown.filter((text) => text === "Inherited from Default")).toHaveLength(2);
    expect(byId("ws-notify-level-all")).not.toBeNull();
    expect(byId("ws-notify-alerts")).not.toBeNull();

    await click("ws-notify-level-off");
    expect(queued().at(-1)).toEqual({ layer: "space", space: "alpha", kind: "notify", key: "level", value: "off" });
    await tick();
    expect(settings().spaces.alpha.notify.level).toBe("off");
    expect(texts()).toContain("Set for this space ·");
  });

  test("role, Assistant and ingress writes are queued for the service, never written by the page", async () => {
    const before = readFileSync(settingsPath, "utf8");
    view.saveRole("reviewer", { model: "sonnet", effort: "high" }, cx);
    view.saveAssistant({ effort: "xhigh" }, cx);
    view.saveIngress({ source: "gitlab", value: { adapter: "gitlab", space: "alpha" } }, cx);
    await settle();

    const posted = queued();
    expect(posted.some((item) => item.kind === "role" && item.key === "model" && item.value === "sonnet")).toBe(true);
    expect(posted.some((item) => item.kind === "role" && item.key === "effort" && item.value === "high")).toBe(true);
    expect(posted.some((item) => item.kind === "assistant" && item.key === "effort" && item.value === "xhigh")).toBe(true);
    expect(posted.some((item) => item.kind === "ingress" && item.source === "gitlab")).toBe(true);
    // The page wrote none of the three files itself: it posted them, and the service applied them.
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).everywhere.roles.reviewer)
      .toEqual({ model: "sonnet", effort: "high" });
    expect(JSON.parse(readFileSync(assistantPath, "utf8")).everywhere.assistant).toEqual({ effort: "xhigh" });
    expect(JSON.parse(readFileSync(sourcesPath, "utf8")).sources.gitlab.space).toBe("alpha");

    await tick();

    // The tabs read the service's snapshot, not the files they used to open themselves.
    expect(view.roleRunners.reviewer).toEqual({ value: { model: "sonnet", effort: "high" }, source: "everywhere", own: true });
    expect(view.assistantRunner).toEqual({ value: { effort: "xhigh" }, source: "everywhere", own: true });
    expect(view.ingressState.sources.gitlab).toEqual({ adapter: "gitlab", space: "alpha" });
    expect(view.pushedFrom).toBeNull();
  });

  test("the Machines page has five rows and health, nothing to pick, and writes Everywhere", async () => {
    await click("collie-settings-machines");
    const shown = texts();
    expect(shown).toContain("The same for every space.");
    expect(shown).toContain("Machines");
    expect(shown).toContain("When new tasks wait, on every machine");
    for (const label of ["Memory busy above", "CPU busy above", "Disk busy above",
      "Workers run at low priority", "Memory cap per worker"]) {
      expect(shown).toContain(label);
    }
    // Everywhere holds nothing here, so every row is the adapter's default.
    expect(shown.filter((text) => text === "Inherited from Default")).toHaveLength(5);
    expect(shown).toContain("80%");
    expect(shown).toContain("100%");
    expect(shown).toContain("90%");
    expect(shown).toContain("Off");

    expect(shown).toContain("This computer");
    expect(shown).toContain("Health");
    expect(shown).toContain("Read just now");
    expect(shown).toContain("CPU");
    expect(shown).toContain("89%");
    expect(shown).toContain("Load 10.6 on 12 cores");
    expect(shown).toContain("Memory");
    expect(shown).toContain("14.4 of 24.0 GB");
    expect(shown).toContain("Disk");
    expect(shown).toContain("home 82% · 82 GB free");

    // Nothing to pick: these rows are the same for every Space and every machine.
    expect(byId("machines-scope-pick")).toBeNull();
    expect(byId("machines-scope-local")).toBeNull();
    expect(byId("workspace-scope-alpha")).toBeNull();

    await click("ws-machine-start_memory-inc");
    expect(queued().at(-1)).toEqual({ layer: "everywhere", kind: "machine", key: "start_memory", value: 85 });
    await tick();
    expect(settings().everywhere.machine.start_memory).toBe(85);
    // Another machine's own rows are left exactly as they were.
    expect(settings().machines).toEqual({ vm: { machine: { start_memory: 50 } } });
    expect(texts()).toContain("Set for Everywhere ·");
  });
});

describe("Settings › Incoming", () => {
  test("one editor holds what the scope runs on: the standard, then a Space's own words over it", async () => {
    await click("collie-settings-tab-workspace");
    // An earlier page picked a Space; start from Everywhere.
    await click("workspace-scope-pick");
    await click("workspace-scope-everywhere");
    await click("collie-settings-incoming");
    // The first start filled Everywhere with Collie's own policy: that is what the editor holds.
    expect(view.policyField.content().text).toContain("不足以建 Task");
    expect(texts().some((text) => typeof text === "string" && text.includes("Set for Everywhere"))).toBe(true);
    expect(texts()).toContain("Reset");

    // Typing marks it Unsaved and writes nothing yet; the timer two seconds later writes it.
    const before = queued().length;
    view.policyField.set_value("只接指派给我的。");
    view.policyField.emit("change", cx);
    expect(texts()).toContain("Unsaved");
    expect(queued().length).toBe(before);
    await fireTimers();
    expect(queued().at(-1)).toEqual({ layer: "everywhere", kind: "policy", key: "policy", value: "只接指派给我的。" });
    expect(texts()).toContain("Saved");
    expect(texts()).toContain("Reset");

    // A Space that sets nothing is not initialised with a copy of the standard: its editor is empty,
    // and the line under it says what it runs on instead.
    await click("workspace-scope-pick");
    await click("workspace-scope-alpha");
    expect(view.policyField.content().text).toBe("");
    expect(texts().some((text) => typeof text === "string" && text.includes("Inherited from Everywhere"))).toBe(true);
    expect(texts()).not.toContain("Reset");

    // Its own words replace the standard.
    view.policyField.set_value("这里只做数据修复。");
    view.policyField.emit("change", cx);
    await fireTimers();
    expect(queued().at(-1)).toEqual({ layer: "space", space: "alpha", kind: "policy", key: "policy", value: "这里只做数据修复。" });
    expect(texts().some((text) => typeof text === "string" && text.includes("Set for this space"))).toBe(true);
    expect(texts()).not.toContain("Reset");

    // Emptying it is how the Space inherits again, and the editor goes back to empty.
    view.policyField.set_value("");
    view.policyField.emit("change", cx);
    await fireTimers();
    expect(queued().at(-1)).toEqual({ layer: "space", space: "alpha", kind: "policy", key: "policy", value: null });
    expect(view.policyField.content().text).toBe("");
  });

  test("a scope change never leaves another scope's words in the editor", async () => {
    await click("collie-settings-tab-workspace");
    await click("workspace-scope-pick");
    await click("workspace-scope-alpha");
    await click("collie-settings-incoming");
    view.policyField.set_value("写给 alpha 的字。");
    view.policyField.emit("change", cx);
    // Switch before the two seconds are up: the edit belongs to the Space it was typed in, and the
    // editor now holds what the new scope runs on — never the words typed for the old one.
    await click("workspace-scope-pick");
    await click("workspace-scope-everywhere");
    expect(queued().at(-1)).toEqual({ layer: "space", space: "alpha", kind: "policy", key: "policy", value: "写给 alpha 的字。" });
    expect(view.policyField.content().text).not.toContain("写给 alpha 的字。");
  });

  test("Everywhere's Reset puts Collie's own policy back", async () => {
    await click("collie-settings-tab-workspace");
    await click("workspace-scope-pick");
    await click("workspace-scope-everywhere");
    await click("collie-settings-incoming");
    view.policyField.set_value("我的覆盖");
    view.policyField.emit("blur", cx);
    await settle();
    expect(queued().at(-1).value).toBe("我的覆盖");
    await click("ws-policy-reset");
    // What the page offers as Collie's own is what is written, and what the editor then holds.
    expect(queued().at(-1)).toMatchObject({ layer: "everywhere", kind: "policy", key: "policy" });
    expect(queued().at(-1).value).toContain("不足以建 Task");
    expect(view.policyField.content().text).toContain("不足以建 Task");
  });

  test("leaving the field writes at once, without waiting for the two seconds", async () => {
    await click("collie-settings-tab-workspace");
    await click("workspace-scope-pick");
    await click("workspace-scope-everywhere");
    await click("collie-settings-incoming");
    const before = queued().length;
    view.policyField.set_value("失焦就写。");
    view.policyField.emit("change", cx);
    expect(queued().length).toBe(before);
    view.policyField.emit("blur", cx);
    await settle();
    expect(queued().at(-1)).toEqual({ layer: "everywhere", kind: "policy", key: "policy", value: "失焦就写。" });
    expect(texts()).toContain("Saved");
  });

  test("an older timer writes nothing once a newer edit exists", async () => {
    await click("collie-settings-tab-workspace");
    await click("workspace-scope-pick");
    await click("workspace-scope-everywhere");
    await click("collie-settings-incoming");
    const before = queued().length;
    view.policyField.set_value("第一版");
    view.policyField.emit("change", cx);
    view.policyField.set_value("第二版");
    view.policyField.emit("change", cx);
    // Both timers run: the first one is stale and must not write what was typed before the second.
    await fireTimers();
    expect(queued().length).toBe(before + 1);
    expect(queued().at(-1).value).toBe("第二版");
  });

  test("a refresh while an edit is pending leaves the field alone", async () => {
    await click("collie-settings-tab-workspace");
    await click("workspace-scope-pick");
    await click("workspace-scope-alpha");
    await click("collie-settings-incoming");
    view.policyField.set_value("还没写完。");
    view.policyField.emit("change", cx);
    await view.loadWorkspace(cx);
    await settle();
    expect(view.policyField.content().text).toBe("还没写完。");
    expect(texts()).toContain("Unsaved");
  });

  test("a Space on another machine shows its words read-only, and a write there is refused", async () => {
    // Its words are already set where its own window is: this one only shows them.
    const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
    stored.spaces = { ...(stored.spaces ?? {}), gamma: { policy: "第一行\n第二行" } };
    writeFileSync(settingsPath, JSON.stringify(stored, null, 2));
    await tick();

    await click("collie-settings-tab-workspace");
    await click("workspace-scope-pick");
    await click("workspace-scope-gamma");
    await click("collie-settings-incoming");
    expect(texts().some((text) => typeof text === "string" && text.includes("read-only"))).toBe(true);
    // Line by line: a multi-line selectable text renders as nothing, so each line is its own.
    expect(texts()).toContain("第一行");
    expect(texts()).toContain("第二行");
    // Nothing to type into, and the service refuses a write for another machine anyway.
    view.savePolicy("不该写进去", cx);
    await settle();
    expect(texts()).not.toContain("Saved");
    expect(texts().some((text) => typeof text === "string" && text.includes("another machine"))).toBe(true);
  });

  test("leaving the page writes what is pending", async () => {
    await click("collie-settings-tab-workspace");
    await click("workspace-scope-pick");
    await click("workspace-scope-beta");
    await click("collie-settings-incoming");
    const before = queued().length;
    view.policyField.set_value("切页之前写完。");
    view.policyField.emit("change", cx);
    expect(queued().length).toBe(before);
    await click("collie-settings-task");
    expect(queued().at(-1)).toEqual({ layer: "space", space: "beta", kind: "policy", key: "policy", value: "切页之前写完。" });
  });

  test("over the cap it writes nothing and says why", async () => {
    await click("collie-settings-tab-workspace");
    await click("workspace-scope-pick");
    await click("workspace-scope-everywhere");
    await click("collie-settings-incoming");
    const before = queued().length;
    view.policyField.set_value("x".repeat(2001));
    view.policyField.emit("change", cx);
    expect(texts()).toContain("Too long: 2001 / 2000");
    await fireTimers();
    expect(queued().length).toBe(before);
  });
});

describe("Settings › Connections", () => {
  const pullConfig = {
    connections: { "gitlab-internal": { provider: "gitlab", api_base_url: "https://git.example.test/api/v4", token_env: "COLLIE_TEST_TOKEN" } },
    sources: {
      "miergo-mrs": { connection: "gitlab-internal", kinds: ["merge_request"], repos: ["olap/miergo"], states: ["opened"], every: "60s", space_map: { "olap/miergo": "alpha" } },
      "stray-issues": { connection: "gitlab-internal", kinds: ["issue"], repos: ["olap/stray"], states: ["opened"], every: "60s" },
    },
    clients: {},
  };

  test("adding a repository queues it, and a duplicate says so instead of looking dead", async () => {
    writeFileSync(sourcesPath, JSON.stringify(pullConfig, null, 2));
    process.env.COLLIE_TEST_TOKEN = "tok";
    await service.refreshSettingsSnapshot();
    await view.readSnapshotState(cx);
    await settle();
    await click("collie-settings-tab-ingress");
    await click("collie-settings-pull-gitlab");

    // A repository already in the list: nothing is queued, and the page says why.
    const before = queued().length;
    view.newSource.set_value("olap/miergo");
    await click("ingress-add-source");
    expect(queued().length).toBe(before);
    expect(texts().some((text) => typeof text === "string" && text.includes("已经在列表里"))).toBe(true);

    // A new one is queued, the input is cleared, and the row is there.
    view.newSource.set_value("olap/other");
    await click("ingress-add-source");
    expect(queued().at(-1)).toMatchObject({ source: "olap/other" });
    expect(view.newSource.content().text).toBe("");
    expect(texts()).toContain("olap/other");
    expect(texts().some((text) => typeof text === "string" && text.includes("error:"))).toBe(false);
  });

  test("a repository's row says which Space it reads into, and a pick rebinds it", async () => {
    writeFileSync(sourcesPath, JSON.stringify(pullConfig, null, 2));
    process.env.COLLIE_TEST_TOKEN = "tok";
    await service.refreshSettingsSnapshot();
    await view.readSnapshotState(cx);
    await settle();
    await click("collie-settings-tab-ingress");
    await click("collie-settings-pull-gitlab");

    const shown = texts();
    // miergo-mrs routes through its own mapping; stray-issues resolves to nothing and says so.
    expect(shown).toContain("Alpha");
    expect(shown).toContain("没有 Space：这个仓库的事件会被拒绝");

    // The picker lists every Space and the unbound choice; a pick queues this repository's own
    // mapping, so the pick takes effect for it and for nothing else.
    await click("ingress-miergo-mrs-pick");
    expect(texts()).toContain("没有 Space（不投递）");
    expect(texts()).toContain("Beta");
    await click("ingress-miergo-mrs-beta");
    const rebind = queued().at(-1);
    expect(rebind).toMatchObject({ kind: "ingress", source: "miergo-mrs" });
    expect(rebind.value.space_map["olap/miergo"]).toBe("beta");
    expect(rebind.value.space).toBeUndefined();
  });

  test("a pick for one repository of a source leaves the others on the source's Space", async () => {
    writeFileSync(sourcesPath, JSON.stringify({
      ...pullConfig,
      sources: {
        "two-repos": { connection: "gitlab-internal", kinds: ["merge_request"], repos: ["olap/one", "olap/two"], states: ["opened"], every: "60s", space: "alpha" },
      },
    }, null, 2));
    process.env.COLLIE_TEST_TOKEN = "tok";
    await service.refreshSettingsSnapshot();
    await view.readSnapshotState(cx);
    await settle();
    await click("collie-settings-tab-ingress");
    await click("collie-settings-pull-gitlab");

    // The row shows the first repository; the other one rides the source's Space and says so.
    expect(texts()).toContain("olap/one");
    expect(texts().some((text) => typeof text === "string" && text.includes("olap/two → alpha（跟随默认）"))).toBe(true);

    await click("ingress-two-repos-pick");
    await click("ingress-two-repos-beta");
    const picked = queued().at(-1);
    expect(picked).toMatchObject({ kind: "ingress", source: "two-repos" });
    expect(picked.value.space_map).toEqual({ "olap/one": "beta" });
    // The source's Space is untouched, so olap/two keeps reading into Alpha.
    expect(picked.value.space).toBe("alpha");

    // Refusing one repository refuses that one only.
    await click("ingress-two-repos-pick");
    await click("ingress-two-repos-none");
    expect(queued().at(-1).value.space_map).toEqual({ "olap/one": "" });
    expect(queued().at(-1).value.space).toBe("alpha");
  });

  test("the sidebar lists Client and the two providers, and a provider groups sources by the Space they read into", async () => {
    writeFileSync(sourcesPath, JSON.stringify(pullConfig, null, 2));
    process.env.COLLIE_TEST_TOKEN = "tok";
    await service.refreshSettingsSnapshot();
    await view.readSnapshotState(cx);
    await settle();

    // This tab used to throw "not a function": the page's data field shadowed its own render method.
    await click("collie-settings-tab-ingress");
    expect(byId("collie-settings-push")).not.toBeNull();
    expect(byId("collie-settings-pull-gitlab")).not.toBeNull();
    expect(byId("collie-settings-pull")).toBeNull();

    await click("collie-settings-pull-gitlab");
    const shown = texts();
    // A source is one repository now: its row carries the Space, the events and the check.
    expect(shown).toContain("GitLab");
    expect(shown).not.toContain("Pull · GitLab");
    expect(shown).not.toContain("Applies to");
    // The card is named by the provider and, once the check answers, by who it is.
    // No token configured yet: the card says unconnected, not the provider with a placeholder.
    expect(shown).toContain("未连接");
    expect(shown).toContain("olap/miergo");
    expect(shown).toContain("Poll now");
    expect(shown).toContain("not polled yet");
    expect(shown).toContain("Token");
    expect(shown).not.toContain("merge_request · issue");
    expect(shown).toContain("拉取间隔");
    expect(byId("ingress-add-source")).not.toBeNull();
    expect(byId("ingress-poll-miergo-mrs")).not.toBeNull();
    expect(byId("kinds-miergo-mrs-merge_request")).toBeNull();
    expect(byId("states-miergo-mrs-opened")).toBeNull();
    // Nothing to switch: the row says what it reads.
    expect(byId("read-miergo-mrs-merge_request")).toBeNull();
    expect(byId("read-miergo-mrs-issue")).toBeNull();
    expect(byId("read-miergo-mrs-note")).toBeNull();
    // One connection per provider: with one already there, there is nothing to add.
    expect(byId("ingress-add-connection")).toBeNull();
    expect(shown).not.toContain("Space id");

    // Save is grey while nothing was edited, and an edit enables it.
    const save = byId("connection-save-gitlab-internal");
    expect(save).not.toBeNull();
    expect(save.props.opacity).toBe(0.5);
    view.connectionInputs["gitlab-internal"].token.set_value("not-a-real-token");
    view.connectionInputs["gitlab-internal"].token.emit("change", cx);
    expect(byId("connection-save-gitlab-internal").props.opacity).not.toBe(0.5);
    expect(texts()).toContain("unsaved");
  });

  test("Poll now reaches the service, and the card then shows what it saw", async () => {
    await click("collie-settings-pull-gitlab");
    await click("ingress-poll-miergo-mrs");
    expect(queued().at(-1)).toEqual({ name: "miergo-mrs" });
    await tick();
    await view.readSnapshotState(cx);
    await settle();

    const state = service.ingressView().activity;
    expect(state.sources["miergo-mrs"].counts.accepted).toBe(1);
    expect(state.sources["miergo-mrs"].last_error).toBeNull();
    const status = texts().find((text) => typeof text === "string" && text.startsWith("last poll "));
    expect(status).toBeDefined();
    expect(status).toContain("accepted 1");
    expect(status).toContain("duplicate 0");
  });

  test("a source's since marks unsaved and saves; Pause and Replay reach the service", async () => {
    writeFileSync(sourcesPath, JSON.stringify(pullConfig, null, 2));
    process.env.COLLIE_TEST_TOKEN = "tok";
    await service.refreshSettingsSnapshot();
    await view.readSnapshotState(cx);
    await settle();
    await click("collie-settings-tab-ingress");
    await click("collie-settings-pull-gitlab");

    // Save is grey while nothing changed; typing marks the field unsaved and enables it.
    expect(byId("ingress-since-save-miergo-mrs")).not.toBeNull();
    expect(byId("ingress-since-save-miergo-mrs").props.opacity).toBe(0.5);
    expect(view.sourceDirty.has("miergo-mrs")).toBe(false);
    view.sourceInputs["miergo-mrs"].since.set_value("2026-12-01T00:00:00.000Z");
    view.sourceInputs["miergo-mrs"].since.emit("change", cx);
    await settle();
    expect(byId("ingress-since-save-miergo-mrs").props.opacity).not.toBe(0.5);
    expect(view.sourceDirty.has("miergo-mrs")).toBe(true);
    expect(JSON.parse(readFileSync(sourcesPath, "utf8")).sources["miergo-mrs"].since).toBeUndefined();
    await click("ingress-since-save-miergo-mrs");
    expect(JSON.parse(readFileSync(sourcesPath, "utf8")).sources["miergo-mrs"].since).toBe("2026-12-01T00:00:00.000Z");
    expect(view.ingressState.sources["miergo-mrs"].since).toBe("2026-12-01T00:00:00.000Z");
    expect(view.sourceDirty.has("miergo-mrs")).toBe(false);
    expect(texts().some((text) => typeof text === "string" && text.includes("backfill pending"))).toBe(true);

    // Pause writes the flag; the row says paused and offers Resume.
    await click("ingress-pause-miergo-mrs");
    expect(queued().at(-1)).toMatchObject({ kind: "ingress", source: "miergo-mrs", value: { paused: true } });
    expect(JSON.parse(readFileSync(sourcesPath, "utf8")).sources["miergo-mrs"].paused).toBe(true);
    await tick();
    expect(texts()).toContain("Resume");
    expect(texts().some((text) => typeof text === "string" && text.includes("paused"))).toBe(true);

    // A refused Pause write lands on the row, not the page bottom, and the toggle rolls back.
    const realWrite = service.writeWorkspaceSetting.bind(service);
    service.writeWorkspaceSetting = async () => { throw new Error("refused for the test"); };
    await click("ingress-pause-miergo-mrs");
    service.writeWorkspaceSetting = realWrite;
    expect(view.error ?? null).toBeNull();
    expect(view.sourceErrors["miergo-mrs"]).toContain("refused for the test");
    expect(texts().some((text) => typeof text === "string" && text.includes("refused for the test"))).toBe(true);
    expect(view.ingressState.sources["miergo-mrs"].paused).toBe(true);
    expect(texts()).toContain("Resume");

    // Replay posts the explicit window; Poll now without a window does not carry one.
    view.sourceInputs["miergo-mrs"].replaySince.set_value("2026-12-01T00:00:00.000Z");
    view.sourceInputs["miergo-mrs"].replayUntil.set_value("2026-12-02T00:00:00.000Z");
    await click("ingress-replay-miergo-mrs");
    expect(queued().at(-1)).toEqual({
      name: "miergo-mrs", since: "2026-12-01T00:00:00.000Z", until: "2026-12-02T00:00:00.000Z",
    });
    // Replay with no window is refused instead of quietly becoming a force poll.
    view.sourceInputs["miergo-mrs"].replaySince.set_value("");
    view.sourceInputs["miergo-mrs"].replayUntil.set_value("");
    const before = queued().length;
    await click("ingress-replay-miergo-mrs");
    expect(queued().length).toBe(before);
    expect(view.sourceErrors["miergo-mrs"]).toContain("Replay needs since");
    expect(texts().some((text) => typeof text === "string" && text.includes("Replay needs since"))).toBe(true);
    await tick();
    await click("ingress-poll-miergo-mrs");
    expect(queued().at(-1)).toEqual({ name: "miergo-mrs" });
    expect(view.sourceErrors["miergo-mrs"]).toBeUndefined();
    expect(texts().some((text) => typeof text === "string" && text.includes(" · backfilled"))).toBe(true);
    expect(texts().some((text) => typeof text === "string" && text.includes("Replay needs since"))).toBe(false);

    // Moving since to another window makes the row pending again.
    view.sourceInputs["miergo-mrs"].since.set_value("2026-12-05T00:00:00.000Z");
    view.sourceInputs["miergo-mrs"].since.emit("change", cx);
    await click("ingress-since-save-miergo-mrs");
    expect(JSON.parse(readFileSync(sourcesPath, "utf8")).sources["miergo-mrs"].since).toBe("2026-12-05T00:00:00.000Z");
    expect(texts().some((text) => typeof text === "string" && text.includes("backfill pending"))).toBe(true);
  });

  test("a failing source shows consecutive failures and when the first one started", async () => {
    writeFileSync(sourcesPath, JSON.stringify({
      connections: { "gitlab-internal": { provider: "gitlab", api_base_url: "https://git.example.test/api/v4" } },
      sources: {
        "no-token": {
          connection: "gitlab-internal", repos: ["olap/miergo"], kinds: ["merge_request"],
          states: ["opened"], space: "alpha",
        },
      },
    }, null, 2));
    await service.refreshSettingsSnapshot();
    await service.pollSources("no-token");
    await service.pollSources("no-token");
    const health = service.ingressView().activity.sources["no-token"];
    expect(health.consecutive_failures).toBe(2);
    expect(typeof health.first_failure_at).toBe("string");
    await service.refreshSettingsSnapshot();
    await view.readSnapshotState(cx);
    await settle();
    await click("collie-settings-tab-ingress");
    await click("collie-settings-pull-gitlab");
    expect(texts().some((text) => typeof text === "string" && text.includes("failing 2× since"))).toBe(true);
    expect(service.sourceList().sources[0]).toMatchObject({
      name: "no-token", activity: expect.objectContaining({ consecutive_failures: 2 }),
    });
  });

  test("a truncated backfill shows its warning and keeps it after the next steady poll", async () => {
    const since = "2026-12-05T00:00:00.000Z";
    writeFileSync(sourcesPath, JSON.stringify({
      connections: { "gitlab-internal": { provider: "gitlab", api_base_url: "https://git.example.test/api/v4", token_env: "COLLIE_TEST_TOKEN" } },
      sources: {
        "miergo-mrs": {
          connection: "gitlab-internal", kinds: ["merge_request"], repos: ["olap/miergo"],
          states: ["opened"], space: "alpha", since,
        },
      },
    }, null, 2));
    process.env.COLLIE_TEST_TOKEN = "tok";
    // Fifty out-of-window objects per page hit the 40-page cap without building an Event.
    const old = Array.from({ length: 50 }, (_, index) => ({
      ...POLL_ITEM, iid: index + 1, updated_at: "2026-12-01T00:00:00.000Z", created_at: "2026-12-01T00:00:00.000Z",
    }));
    pollPage = async () => old;
    try {
      await service.pollSources("miergo-mrs");
    } finally {
      pollPage = async () => [POLL_ITEM];
    }
    // The following steady poll has no warnings of its own.
    await service.pollSources("miergo-mrs");
    await service.refreshSettingsSnapshot();
    await view.readSnapshotState(cx);
    await settle();
    await click("collie-settings-tab-ingress");
    await click("collie-settings-pull-gitlab");
    const warning = texts().find((text) => typeof text === "string" && text.startsWith("warning:"));
    expect(warning).toBeDefined();
    expect(warning).toContain("truncated after 40 pages");
    expect(service.sourceList().sources[0].since_warnings.join(" ")).toContain("truncated after 40 pages");
  });

  test("Push lists apps as rows with a copy and a remove icon, and New adds one in place", async () => {
    writeFileSync(sourcesPath, JSON.stringify({
      ...pullConfig,
      apps: { "im-bridge": { key_sha256: "0".repeat(64), key_prefix: "collie_sk_abc", space: "alpha", enabled: true } },
    }, null, 2));
    service.recordAppActivity("im-bridge", "accepted");
    await service.refreshSettingsSnapshot();
    await view.readSnapshotState(cx);
    await settle();

    await click("collie-settings-push");
    const shown = texts();
    expect(shown).toContain("Client");
    expect(shown).toContain("Apps");
    expect(shown).not.toContain("Applies to");
    expect(shown).toContain("im-bridge");
    expect(shown.some((text) => typeof text === "string" && text.includes("sk-************"))).toBe(true);
    // An app that has sent nothing says nothing about it.
    expect(shown.some((text) => typeof text === "string" && text.includes("nothing sent"))).toBe(false);
    expect(shown.some((text) => typeof text === "string" && text.includes("accepted 1"))).toBe(true);
    // Two actions per app: the key action and remove. The key action is always there; for an app
    // whose key this page never held it offers to mint a new one.
    expect(byId("app-remove-im-bridge")).not.toBeNull();
    expect(byId("app-copy-im-bridge")).not.toBeNull();
    await click("app-copy-im-bridge");
    expect(byId("rotate-confirm")).not.toBeNull();
    expect(texts().some((text) => typeof text === "string" && text.includes("旧的 key 取不回来"))).toBe(true);
    await click("rotate-confirm-yes");
    expect(byId("rotate-confirm")).toBeNull();
    const rotated = queued().find((item) => item.app === "im-bridge");
    expect(rotated).toMatchObject({ kind: "ingress", app: "im-bridge" });
    expect(rotated.value.key).toMatch(/^collie_sk_[0-9a-f]{48}$/);
    expect(byId("ingress-add-app")).not.toBeNull();
    expect(byId("app-key-dialog")).toBeNull();

    // The example is a code box holding the real request, not a caption.
    const cli = view.exampleState.value();
    expect(cli).toContain("collie intake event --file event.json --token-env COLLIE_INGRESS_KEY");
    expect(cli).toContain('"space":"alpha"');
    expect(byId("push-example-copy")).not.toBeNull();
    await click("example-tab-http");
    texts();
    expect(view.exampleState.value()).toContain("curl -X POST http://127.0.0.1:8787/v1/ingress");
    await click("example-tab-cli");
    texts();

    // Every app is listed, and the example uses the Space the first one files into.
    const all = texts();
    expect(all).toContain("im-bridge");
    expect(view.exampleState.value()).toContain('"space":"alpha"');

    // New adds an app in place, under the name typed: no dialog, the row shows a masked key, and
    // the copy icon carries the real one.
    view.newApp.set_value("im-bridge-2");
    await click("ingress-add-app");
    expect(byId("app-key-dialog")).toBeNull();
    const created = queued().find((item) => item.app === "im-bridge-2");
    expect(created).toMatchObject({ kind: "ingress", app: "im-bridge-2" });
    expect(created.value.space).toBe("alpha");
    expect(created.value.key).toMatch(/^collie_sk_[0-9a-f]{48}$/);
    expect(texts().some((text) => typeof text === "string" && text.includes(created.value.key))).toBe(false);
    expect(texts().some((text) => typeof text === "string" && text.includes("sk-************"))).toBe(true);
    await click("app-copy-im-bridge-2");
    expect(copied.at(-1)).toBe(created.value.key);
    texts();
    expect(texts().some((text) => text === "copied")).toBe(true);

    // Remove is immediate: one write, no confirmation.
    await click("app-remove-im-bridge-2");
    expect(queued().filter((item) => item.app === "im-bridge-2").at(-1))
      .toEqual({ kind: "ingress", app: "im-bridge-2", value: null });

    // An empty name still works: it takes the next free app-N.
    await click("ingress-add-app");
    expect(queued().some((item) => item.app === "app_1")).toBe(true);

    // The service keeps a hash and a prefix, never the key.
    await tick();
    const stored = JSON.parse(readFileSync(sourcesPath, "utf8"));
    expect(stored.apps["im-bridge-2"]).toBeUndefined();
    expect(stored.apps["im-bridge"].key_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(created.value.key);
  });

  test("with no connection the Pull page says how to connect one, and Push its empty state", async () => {
    writeFileSync(sourcesPath, JSON.stringify({ connections: {}, sources: {}, clients: {} }, null, 2));
    await service.refreshSettingsSnapshot();
    await view.readSnapshotState(cx);
    await settle();

    await click("collie-settings-pull-gitlab");
    const pull = texts();
    // The provider tabs are there, and an empty connection says what to fill in.
    expect(pull).toContain("GitLab");
    expect(pull).toContain("GitHub");
    // The connection is a form: empty fields to fill, not an empty state.
    expect(pull.some((text) => typeof text === "string" && text.includes("API base URL"))).toBe(true);
    expect(byId("ingress-add-source")).not.toBeNull();
    // The connection is a form: no add button.
    expect(byId("ingress-add-connection")).toBeNull();

    await click("collie-settings-push");
    const push = texts();
    expect(push.some((text) => typeof text === "string" && text.includes("还没有 app"))).toBe(true);
    expect(push.some((text) => typeof text === "string" && text.includes("通过 cli/http 请求 collie"))).toBe(true);
  });

  test("Assistant and Driver pages offer omp and pi with their own effort and permissions", async () => {
    await click("collie-settings-tab-collaboration");
    expect(byId("assistant-agent-claude", tree())).not.toBeNull();
    expect(byId("assistant-agent-omp", tree())).not.toBeNull();
    expect(byId("assistant-agent-pi", tree())).not.toBeNull();
    // Claude's Assistant keeps its original three permission modes.
    expect(byId("assistant-perm-auto", tree())).not.toBeNull();
    expect(byId("assistant-perm-acceptEdits", tree())).not.toBeNull();
    expect(byId("assistant-perm-plan", tree())).toBeNull();
    expect(byId("assistant-perm-bypassPermissions", tree())).toBeNull();

    await click("assistant-agent-omp");
    expect(byId("assistant-effort-auto", tree())).not.toBeNull();
    expect(byId("assistant-effort-persistent", tree())).not.toBeNull();
    expect(byId("assistant-perm-full", tree())).not.toBeNull();

    await click("assistant-agent-pi");
    expect(byId("assistant-effort-max", tree())).not.toBeNull();
    expect(byId("assistant-effort-persistent", tree())).toBeNull();
    expect(byId("assistant-perm-auto", tree())).toBeNull();

    await click("collie-settings-driver");
    expect(byId("driver-agent-omp", tree())).not.toBeNull();
    expect(byId("driver-agent-pi", tree())).not.toBeNull();
    await click("driver-agent-pi");
    expect(byId("driver-effort-off", tree())).not.toBeNull();
    expect(byId("driver-effort-persistent", tree())).toBeNull();
  });
});
