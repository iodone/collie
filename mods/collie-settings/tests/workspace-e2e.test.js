// The Workspace page against the real service: the three groups, their rows and provenance, and
// writes that land in settings.json only because the service put them there.
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../../../service/main.ts";
import { startAnswerServer } from "../../../service/answer-server.ts";

const root = new URL("../../..", import.meta.url).pathname;
const python = Bun.which("python3") ?? "python3";
const ruleset = await Bun.file(join(root, "protocol", "fixtures", "ruleset.json")).json();

// The page's world: a temp home, a temp state dir with the service's socket, two fake Spaces.
const scratch = mkdtempSync(join(tmpdir(), "collie-settings-e2e-"));
const appHomePath = join(scratch, "home");
const stateDir = join(scratch, "state");
const configDir = join(scratch, "config");
const settingsPath = join(scratch, "settings.json");
mkdirSync(appHomePath, { recursive: true });
mkdirSync(stateDir, { recursive: true });
mkdirSync(configDir, { recursive: true });
// The page runs `${appHome()}/bin/collie`; the repo's CLI answers, against this test's service.
symlinkSync(join(root, "bin"), join(appHomePath, "bin"));

const SPACES = [
  { id: "alpha", name: "Alpha", folder: join(scratch, "alpha"), machine: null },
  { id: "beta", name: "Beta", folder: join(scratch, "beta"), machine: null },
];
const HEALTH = {
  at: 1796000000000, cores: 12, load: 10.6, cpu: 89,
  mem_total: 25769803776, mem_used: 15461882265, memory: 60, disk: 82,
  disks: [{ path: "home", pct: 82, free_gb: 82 }],
};

// Everywhere sets one Task key and one machine row; another machine's rows are read-only here.
writeFileSync(settingsPath, JSON.stringify({
  everywhere: { tasks: { max_running: 2 } },
  machines: { vm: { machine: { start_memory: 50 } } },
}, null, 2));

const service = new CollieService({
  stateDir, configDir, ruleset, settingsPath,
  agent: { run: async () => [] },
  workspaces: Object.fromEntries(SPACES.map((space) => [space.id, { folder: space.folder }])),
  // The health probe is the vendored machine module; here it answers with a known reading.
  runtime: { run: async () => JSON.stringify({ health: HEALTH }) },
});
const server = startAnswerServer(service, join(stateDir, "service.sock"));
await new Promise((done) => (server.listening ? done() : server.once("listening", done)));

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
const run = (command, args) => track((async () => {
  const argv = command.endsWith("/bin/collie") && args[0] === "settings"
    ? [...args, "--root", appHomePath, "--state-dir", stateDir]
    : args;
  // The repo's CLI is Python; everything else (the page's `sh -c` writes) runs as it is.
  const spawnArgv = [];
  if (command.endsWith("/bin/collie")) spawnArgv.push(python, command);
  else spawnArgv.push(command);
  for (const arg of argv) spawnArgv.push(arg);
  const child = Bun.spawn(spawnArgv, {
    cwd: appHomePath,
    env: { ...process.env, HOME: appHomePath, COLLIE_STATE_DIR: stateDir },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { code, stdout, stderr };
})());

const noop = () => {};
mock.module("herdr", () => ({
  appHome: () => appHomePath,
  home: () => appHomePath,
  closeOverlay: noop,
  openOverlay: noop,
  props: () => ({}),
  exec: (command, args = []) => run(command, args),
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
  knownAgents: async () => [],
  shared: () => null,
  hc: async () => ({ code: 0, stdout: "{}", stderr: "" }),
}));
mock.module("gpui-kit", () => ({
  View: class {}, div: () => element("div"), svg: (path) => { const el = element("svg"); el[NODE].props.path = path; return el; },
  image: () => element("image"),
}));
mock.module("gpui-base", () => ({
  v_flex: () => element("v_flex"), h_flex: () => element("h_flex"),
  Scrollbar: { vertical: (id) => { const el = element("scrollbar"); el[NODE].props.id = id; return el; } },
  InputState: field(), TextareaState: field(),
  Input: { new: (state) => { const el = element("input"); el[NODE].props.state = state; return el; } },
  Textarea: { new: (state) => { const el = element("textarea"); el[NODE].props.state = state; return el; } },
}));

const { default: InboxSettings } = await import("../main.js");

// --- a page harness: the view, the context it schedules on, and tree helpers ---
const pending = [];
const cx = {
  focus_handle: () => ({ focus: noop }),
  spawn: (fn) => track(Promise.resolve().then(() => fn(cx))),
  notify: noop,
  stop_propagation: noop,
  timer: { after: noop },
};
const view = new InboxSettings();
view.init({}, cx);
await settle();

async function settle() {
  for (let round = 0; round < 200; round += 1) {
    const batch = [...pending.splice(0), ...inflight];
    if (!batch.length) return;
    await Promise.allSettled(batch);
    await Bun.sleep(5);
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
async function click(id) {
  const node = byId(id);
  if (!node) throw new Error(`no element #${id}`);
  await node.props.on_click({}, cx);
  await settle();
}
const settings = () => JSON.parse(readFileSync(settingsPath, "utf8"));

afterAll(() => {
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe("Settings › Workspace", () => {
  test("the sidebar offers Task, Notify and Machines, and Task shows its four rows", async () => {
    await click("collie-settings-tab-workspace");
    const page = tree();
    expect(byId("collie-settings-task", page)).not.toBeNull();
    expect(byId("collie-settings-notify", page)).not.toBeNull();
    expect(byId("collie-settings-machines", page)).not.toBeNull();
    expect(texts(byId("collie-settings-task", page))).toContain("Task");
    expect(texts(byId("collie-settings-notify", page))).toContain("Notify");
    expect(texts(byId("collie-settings-machines", page))).toContain("Machines");

    const shown = texts();
    expect(shown).toContain("Applies to");
    for (const label of ["Tasks at once", "Base branch", "Before you start", "Before you say ready"]) {
      expect(shown).toContain(label);
    }
    // Everywhere holds max_running; the other three come from the adapter's defaults.
    expect(shown).toContain("Set for Everywhere ·");
    expect(shown).toContain("Reset");
    expect(shown.filter((text) => text === "Inherited from Default")).toHaveLength(3);
    expect(byId("ws-max_running-inc", page)).not.toBeNull();
    expect(texts()).toContain("2");
  });

  test("picking a Space re-reads the scope, and the stepper writes through the service", async () => {
    await click("workspace-scope-pick");
    expect(byId("workspace-scope-alpha")).not.toBeNull();
    await click("workspace-scope-alpha");

    const shown = texts();
    expect(shown).toContain("Only this space, on This computer. What it doesn't set is inherited from Everywhere.");
    expect(shown).toContain("Inherited from Everywhere");
    expect(settings().spaces?.alpha?.tasks?.max_running).toBeUndefined();

    await click("ws-max_running-inc");
    expect(settings().spaces.alpha.tasks.max_running).toBe(3);
    expect(texts()).toContain("Set for this space ·");
  });

  test("the Notify page has two rows and its level lands in settings.json", async () => {
    await click("collie-settings-notify");
    const shown = texts();
    expect(shown).toContain("Notify");
    expect(shown).toContain("Alerts on this device");
    expect(shown).toContain("What reaches you from this space's Coordinator. Tasks always alert.");
    expect(shown).toContain("Off: this device gets no alerts.");
    expect(shown.filter((text) => text === "Inherited from Default")).toHaveLength(2);
    expect(byId("ws-notify-level-all")).not.toBeNull();
    expect(byId("ws-notify-alerts")).not.toBeNull();

    await click("ws-notify-level-off");
    expect(settings().spaces.alpha.notify.level).toBe("off");
    expect(texts()).toContain("Set for this space ·");
  });

  test("the Machines page has five rows, health meters, no Space, and writes a machine's own row", async () => {
    await click("collie-settings-machines");
    const shown = texts();
    expect(shown).toContain("The same for every space.");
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

    // The dropdown offers machines, never a Space.
    await click("machines-scope-pick");
    expect(byId("machines-scope-everywhere")).not.toBeNull();
    expect(byId("machines-scope-local")).not.toBeNull();
    expect(byId("machines-scope-vm")).not.toBeNull();
    expect(byId("machines-scope-alpha")).toBeNull();
    expect(byId("workspace-scope-alpha")).toBeNull();
    await click("machines-scope-local");

    await click("ws-machine-start_memory-inc");
    expect(settings().machines.local.machine.start_memory).toBe(85);
    expect(texts()).toContain("Set for this machine ·");
  });
});
