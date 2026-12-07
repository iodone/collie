import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input, TextareaState, Textarea, Editor, EditorState } from "gpui-base";
import { appHome, closeOverlay, exec, home, props, readTextFile, spaces, theme, writeTextFile } from "herdr";
import { blankPlaybookText, blankRoleText, definitionFile } from "./lib/definition-files.js";
import { TEXT, RADIUS, H, button, copyable, copyButton, iconButton, segmented, menuRow, dialogFooter, link, toggleSwitch } from "./lib/ui.js";
import { loadChoices } from "./lib/settings.js";
import { isWorktreePath } from "./core/paths.js";
import { choiceFor } from "./lib/model-choice.js";

const sectionIcon = "mods/collie-chrome/network.svg";
// The one place the page names the service's settings channel.
const channelFile = (name) => `${home()}/.local/state/collie/${name}`;
const SNAPSHOT = () => channelFile("settings-snapshot.json");
const WRITE_DIR = () => channelFile("settings-write");
const PAGE_LOG = () => channelFile("settings-page.log");
const EFFORTS = [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "XHigh"], ["max", "Max"]];
const AGENTS = [["claude", "Claude"], ["codex", "Codex"]];
// The Task settings group: exactly these four keys, in this order. kind is "number" (a stepper),
// "text" (one line) or "multiline".
const TASK_ROWS = [
  ["max_running", "Tasks at once",
    "More than this wait in the queue and start by themselves. Counted per folder.", "number"],
  ["base", "Base branch",
    "New tasks branch from it and their delivery is compared against it. Empty or missing: the branch the folder has checked out.", "text"],
  ["start_notes", "Before you start",
    "Steps the driver does before the work, and again on every continuation.", "multiline"],
  ["finish_notes", "Before you say ready",
    "Steps the driver does before it delivers its Receipt.", "multiline"],
];
// The Notify settings group: what a Space's Coordinator pushes, and whether this device shows it.
// kind is "level" (a segmented control) or "toggle".
const NOTIFY_ROWS = [
  ["level", "Notify",
    "What reaches you from this space's Coordinator. Tasks always alert.", "level"],
  ["alerts", "Alerts on this device",
    "Off: this device gets no alerts.", "toggle"],
];
// The Machines group: the rows the vendored adapter reads on every machine. A Space is not a
// layer here. kind "percent" (a share, shown with %), "load" (a share of the cores, shown as a
// percentage and written back as a share), "toggle" and "gb" (0 is Off).
const MACHINE_ROWS = [
  ["start_memory", "Memory busy above",
    "New tasks there wait while more memory is in use.", "percent", 10, 100, 5],
  ["start_load", "CPU busy above",
    "The 1-minute load, as a share of all its cores.", "load", 25, 400, 25],
  ["start_disk", "Disk busy above",
    "Its home or /tmp, whichever is fuller.", "percent", 10, 100, 5],
  ["low_priority", "Workers run at low priority",
    "Task agents start below the Assistant and your apps, and are ended first when memory runs out.", "toggle"],
  ["worker_memory", "Memory cap per worker",
    "A worker over it is slowed down, not ended. Applies to tasks started after a change.", "gb", 0, null, 1],
];
// Where a value in force comes from, in the person's words.
const SOURCE_WORD = {
  default: "Default",
  everywhere: "Everywhere",
  machine: "This machine",
  space: "This Space",
};

/** Text a person can select and copy. Every label on these pages goes through it. */

export default class InboxSettings extends View {
  init(_props, cx) {
    this.appKeys = {};
    this.rotateApp = null;
    this.tab = "collaboration";
    this.section = "coordinator";
    // What the service's snapshot says about the Collaboration and Ingress tabs.
    this.coordinatorRunner = { value: {}, source: "default", own: false };
    this.roleRunners = {};
    this.ingressState = { connections: {}, sources: {}, clients: {}, poll: {} };
    this.pushedFrom = null;
    this.roles = [];
    this.playbooks = [];
    this.picks = {};
    this.menu = null;
    this.modelMenu = null;
    this.savedAt = 0;
    this.doc = null;
    this.definitionError = null;
    this.viewTab = "prompt";
    this.confirmDelete = false;
    this.fileEditor = TextareaState.new({ placeholder: "frontmatter + prompt", rows: 22 });
    this.fileNameInput = InputState.new({ placeholder: "role.md" });
    this.runnerRole = null;
    this.modelData = null;
    this.modelError = null;
    this.coordinatorCoord = null;
    this.runnerCoords = new Map();
    this.modelSigs = new Map();
    this.saveQueues = {};
    this.connectionInputs = {};
    this.sourceInputs = {};
    this.newConnection = InputState.new({ placeholder: "connection name" });
    this.newSource = InputState.new({ placeholder: "source name" });
    this.newApp = InputState.new({ placeholder: "app name" });
    // Keys this page minted, kept only here so a new app can be copied until the page reloads.
    this.copied = null;
    // Push filters by Space too, and both pages end in a code box holding the real request.
    this.pushSpace = null;
    this.pushScopeOpen = false;
    this.exampleTab = "cli";
    this.pullExampleTab = "request";
    // The example is code: a read-only editor, so it can be read and copied but not edited.
    this.exampleState = EditorState.new({ language: "sh", readonly: true, line_numbers: false, soft_wrap: true, font_size: 12 });
    this.pullExampleState = EditorState.new({ language: "sh", readonly: true, line_numbers: false, soft_wrap: true, font_size: 12 });
    // An app files into one Space; its key is minted here and shown once.
    this.appSpace = null;
    this.appScopeOpen = false;
    this.exampleTab = "cli";
    // Pull is grouped by the Space a source reads into; null is "the first live Space".
    this.pullSpace = null;
    this.pullScopeOpen = false;
    // The Workspace page's "Applies to" scope: null is Everywhere, anything else a Space id.
    this.scope = null;
    this.scopeMenuOpen = false;
    this.workspace = null;
    this.workspaceError = null;
    // The Machines page's "Applies to" scope: null is Everywhere, anything else a machine name.
    this.machines = null;
    this.machinesError = null;
    this.taskInputs = {};
    this.taskShown = {};
    // Field states must exist before the first render: gpui refuses to create them while
    // rendering, so every text row is built here, once.
    for (const [key, , , kind] of TASK_ROWS) {
      if (kind !== "number") this.taskInputs[key] = this.makeTaskInput(key, kind === "multiline");
    }
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      await this.load();
      cx.notify();
    });
  }

  async load() {
    await this.readSnapshotState();
    try {
      const result = await exec(`${appHome()}/bin/collie`, ["roles", "list"]);
      const catalog = JSON.parse(result.stdout || "{}");
      this.roles = Array.isArray(catalog.roles) ? catalog.roles : [];
      this.playbooks = Array.isArray(catalog.playbooks) ? catalog.playbooks : [];
    } catch {
      this.roles = [
        { name: "coordinator", description: "判断、选择 playbook、分发 Ticket/Task", origin: "system" },
        { name: "driver", description: "按 playbook 编排 task", origin: "system" },
      ];
    }
    try {
      this.modelData = await loadChoices();
      this.modelError = null;
      this.coordinatorCoord = this.makeCoord("coordinator", this.coordinatorRunner.value ?? {});
      this.runnerCoords = new Map();
    } catch (error) {
      this.modelError = String(error?.message ?? error);
    }
  }

  saved() { return this.savedAt ? div().text_size(TEXT.label).text_color(theme().dim).child(copyable("Saved", { size: TEXT.label })) : null; }

  queueSave(key, task, cx) {
    // One spawn per write, and the task is handed that spawn's cx: the click's cx is gone by the
    // time the file is written, and using it later is what "cx is no longer valid" means. Writes
    // to one file still wait for each other.
    const previous = this.saveQueues[key] ?? Promise.resolve();
    let done;
    const mine = new Promise((resolve) => { done = resolve; });
    this.saveQueues[key] = previous.catch(() => {}).then(() => mine);
    cx.spawn(async (cx) => {
      try {
        await previous.catch(() => {});
        await task(cx);
        this.savedAt = Date.now();
      } catch (error) { this.error = String(error?.message ?? error); }
      done();
      cx.notify();
      cx.timer.after(2200, (cx) => { this.savedAt = 0; cx.notify(); });
    });
  }

  /** One read of the service's snapshot fills every page: the Workspace scopes, the machines, and
   * what the Collaboration and Ingress tabs show. The page reads no configuration file itself. */
  async readSnapshotState(cx) {
    const snapshot = await this.readSnapshot();
    const collaboration = snapshot?.collaboration ?? {};
    this.pushedFrom = collaboration.pushed_from ?? null;
    this.coordinatorRunner = collaboration.coordinator ?? { value: {}, source: "default", own: false };
    this.roleRunners = collaboration.roles ?? {};
    this.ingressState = snapshot?.ingress ?? { connections: {}, sources: {}, clients: {}, poll: {} };
    this.ensureIngressInputs();
    this.applyWorkspace(snapshot);
    this.applyMachines(snapshot);
    cx?.notify?.();
  }

  /** Every read-append-write on a channel file goes through this one chain, so the queue and the
   * log never lose each other's line. */
  onChannel(step) {
    this.channel = (this.channel ?? Promise.resolve()).then(step, step);
    return this.channel;
  }

  /** One line to the page log, written with the file API rather than exec: a window whose exec
   * never answers can still say how far it got. */
  pageLog(line) {
    const text = `${new Date().toISOString()} ${line}\n`;
    return this.onChannel(async () => {
      const previous = await readTextFile(PAGE_LOG()).catch(() => "");
      await writeTextFile(PAGE_LOG(), `${previous ?? ""}${text}`);
    }).catch(() => {});
  }

  /** Queue writes for the service, which is the only writer of settings.json, coordinator.json
   * and sources.json. */
  /** One file per request: nothing the page wrote can be overwritten under it, and the service
   * takes each file away once it has applied it. Returns the path to wait on. */
  queueWrites(payloads) {
    return this.onChannel(async () => {
      this.writeSeq = (this.writeSeq ?? 0) + 1;
      const path = `${WRITE_DIR()}/${String(Date.now()).padStart(13, "0")}-${String(this.writeSeq).padStart(4, "0")}.json`;
      await writeTextFile(path, JSON.stringify(payloads));
      // Logged after this step, not awaited inside it: the log shares this chain.
      this.pageLog(`writes queued: ${payloads.map((item) => `${item.kind}${item.key ? `.${item.key}` : ""}`).join(", ")}`);
      return path;
    });
  }

  /** The one write path: queue the payloads, then re-read once the service has taken them. */
  queueSetting(payloads, reload, cx) {
    this.queueSave("settings", async (cx) => {
      const path = await this.queueWrites(payloads);
      this.reloadWhenApplied(cx, reload, 20, path);
    }, cx);
  }

  /** The service applies the queue on its next tick and takes the file away; re-read when it is
   * gone rather than after a guessed delay. */
  reloadWhenApplied(cx, reload, tries = 20, path = null) {
    // Every tick gets the cx its own timer callback hands it; a captured one expires.
    const step = (cx) => {
      readTextFile(path).then((pending) => {
        if (pending === null || tries <= 0) { reload(cx); return; }
        tries -= 1;
        cx?.timer?.after(1000, step);
      }).catch(() => reload(cx));
    };
    cx?.timer?.after(1000, step);
  }

  saveCoordinator(patch, cx) {
    const payloads = Object.entries(patch).map(([key, value]) => ({
      layer: "everywhere", file: "coordinator", kind: "coordinator", key, value,
    }));
    this.queueSave("coordinator", async (cx) => {
      if (this.pushedFrom) {
        throw new Error("These settings are a copy pushed from the machine whose window sets them: change them there.");
      }
      const path = await this.queueWrites(payloads);
      this.reloadWhenApplied(cx, (cx) => this.readSnapshotState(cx), 20, path);
    }, cx);
  }

  saveRole(role, patch, cx) {
    const payloads = Object.entries(patch).map(([key, value]) => ({ layer: "everywhere", kind: "role", role, key, value }));
    this.queueSave("tasks", async (cx) => {
      if (this.pushedFrom) {
        throw new Error("These settings are a copy pushed from the machine whose window sets them: change them there.");
      }
      const path = await this.queueWrites(payloads);
      this.reloadWhenApplied(cx, (cx) => this.readSnapshotState(cx), 20, path);
    }, cx);
  }

  /** The Spaces a person can pick: live folders, never a task's worktree. */
  liveSpaces() {
    return spaces().filter((space) => !isWorktreePath(space.folder));
  }

  /** The Workspace scopes come from the service's snapshot: written at boot, after each write and
   * on every tick. The window cannot run the CLI, so this file is what the page reads. */
  loadWorkspace(cx) {
    return this.readSnapshotState(cx);
  }

  applyWorkspace(snapshot) {
    const scope = this.scope;
    const view = scope ? snapshot?.workspace?.[scope] : snapshot?.workspace?.everywhere;
    if (view) {
      this.workspace = view;
      this.workspaceError = null;
      this.syncTaskInputs();
      this.pageLog(`workspace: snapshot scope=${scope ?? "everywhere"}`);
    } else {
      this.workspace = null;
      this.workspaceError = snapshot
        ? "The service has no settings for this scope yet; it refreshes them on its next tick."
        : "The service's settings snapshot is not there: is the Collie service running?";
      this.pageLog(`workspace: no view (${this.workspaceError})`);
    }
  }

  /** The service's snapshot of every scope, read with the file API. */
  async readSnapshot() {
    try {
      return JSON.parse((await readTextFile(SNAPSHOT())) || "{}");
    } catch {
      return null;
    }
  }

  /** The Machines page reads the rows every machine shares and this computer's health. */
  loadMachines(cx) {
    return this.readSnapshotState(cx);
  }

  applyMachines(snapshot) {
    if (snapshot?.machines) {
      this.machines = snapshot.machines;
      this.machinesError = null;
      this.pageLog("machines: snapshot");
    } else {
      this.machines = null;
      this.machinesError = "The service's settings snapshot is not there: is the Collie service running?";
      this.pageLog(`machines: no view (${this.machinesError})`);
    }
  }

  /** The text fields show the value in force; the page never reads settings.json itself. */
  syncTaskInputs() {
    const tasks = this.workspace?.tasks ?? {};
    for (const [key, , , kind] of TASK_ROWS) {
      if (kind === "number") continue;
      const text = String(tasks[key]?.value ?? "");
      this.taskShown[key] = text;
      this.taskInputs[key]?.set_value(text);
    }
  }

  /** One text field per key; leaving it writes what was typed, and an emptied field inherits again.
   * Built in init(): a state created while rendering is refused. */
  makeTaskInput(key, multiline) {
    const state = multiline ? TextareaState.new({ placeholder: "", rows: 4 }) : InputState.new({ placeholder: "" });
    state.set_value(this.taskShown[key] ?? "");
    state.on("blur", (_e, cx) => {
      const text = state.content().text;
      if (text === (this.taskShown[key] ?? "")) return;
      // An emptied field deletes the key, so the field inherits again.
      this.writeSetting({ key, value: text.trim() === "" ? null : text }, cx);
    });
    return state;
  }

  taskInput(key) {
    return this.taskInputs[key];
  }

  /**
   * Write one Task or Notify setting at the picked layer: Everywhere, or the picked Space.
   * Editing a field that isn't overridden yet is what creates the override. A null value deletes
   * the key, so the field inherits again.
   */
  writeSetting({ key, value, kind = "task" }, cx) {
    const space = this.liveSpaces().find((item) => item.id === this.scope) ?? null;
    const payload = {
      layer: space ? "space" : "everywhere",
      ...(space ? { space: space.id } : {}),
      // A Space on another machine is read-only here; naming it lets the service refuse the write
      // too, instead of only the disabled control.
      ...(space?.machine ? { machine: space.machine } : {}),
      kind,
      key,
      value,
    };
    this.queueSetting([payload], () => this.loadWorkspace(cx), cx);
  }

  /** Write one machine row: these are the same for every Space and every machine. */
  writeMachineSetting({ key, value }, cx) {
    this.queueSetting([{ layer: "everywhere", kind: "machine", key, value }], () => this.loadMachines(cx), cx);
  }

  ensureIngressInputs() {
    const list = (text) => text.split(",").map((item) => item.trim()).filter(Boolean);
    for (const [name, connection] of Object.entries(this.ingressState.connections ?? {})) {
      if (this.connectionInputs[name]) continue;
      const provider = InputState.new({ placeholder: "gitlab" });
      const apiBase = InputState.new({ placeholder: "https://host/api/v4" });
      const token = InputState.new({ placeholder: "vault token name" });
      provider.set_value(connection.provider ?? "");
      apiBase.set_value(connection.api_base_url ?? "");
      token.set_value(connection.token_ref ?? "");
      provider.on("blur", (_e, cx) => this.saveConnection(name, { provider: provider.content().text.trim() }, cx));
      apiBase.on("blur", (_e, cx) => this.saveConnection(name, { api_base_url: apiBase.content().text.trim() }, cx));
      token.on("blur", (_e, cx) => this.saveConnection(name, { token_ref: token.content().text.trim() }, cx));
      this.connectionInputs[name] = { provider, apiBase, token };
    }
    for (const [name, source] of Object.entries(this.ingressState.sources ?? {})) {
      if (this.sourceInputs[name]) continue;
      const connection = InputState.new({ placeholder: "connection name" });
      const kinds = InputState.new({ placeholder: "merge_request, issue" });
      const repos = InputState.new({ placeholder: "group/project, group/other" });
      const states = InputState.new({ placeholder: "opened" });
      const every = InputState.new({ placeholder: "60s" });
      const space = InputState.new({ placeholder: "space (optional)" });
      const map = InputState.new({ placeholder: "repo=space, repo=space" });
      connection.set_value(source.connection ?? "");
      kinds.set_value((source.kinds ?? []).join(", "));
      repos.set_value((source.repos ?? []).join(", "));
      states.set_value((source.states ?? []).join(", "));
      every.set_value(source.every ?? "");
      space.set_value(source.space ?? "");
      map.set_value(Object.entries(source.space_map ?? {}).map(([key, value]) => `${key}=${value}`).join(", "));
      connection.on("blur", (_e, cx) => this.saveSource(name, { connection: connection.content().text.trim() }, cx));
      kinds.on("blur", (_e, cx) => this.saveSource(name, { kinds: list(kinds.content().text) }, cx));
      repos.on("blur", (_e, cx) => this.saveSource(name, { repos: list(repos.content().text) }, cx));
      states.on("blur", (_e, cx) => this.saveSource(name, { states: list(states.content().text) }, cx));
      every.on("blur", (_e, cx) => this.saveSource(name, { every: every.content().text.trim() }, cx));
      space.on("blur", (_e, cx) => this.saveSource(name, { space: space.content().text.trim() }, cx));
      map.on("blur", (_e, cx) => {
        const space_map = {};
        for (const part of map.content().text.split(",")) {
          const [key, value] = part.split("=").map((item) => item.trim());
          if (key && value) space_map[key] = value;
        }
        this.saveSource(name, { space_map }, cx);
      });
      this.sourceInputs[name] = { connection, kinds, repos, states, every, space, map };
    }
  }

  saveConnection(name, patch, cx) {
    this.saveIngress({ connection: name, value: { ...(this.ingressState.connections?.[name] ?? {}), ...patch } }, cx);
  }

  saveSource(name, patch, cx) {
    this.saveIngress({ source: name, value: { ...(this.ingressState.sources?.[name] ?? {}), ...patch } }, cx);
  }

  addConnection(cx) {
    const name = this.newConnection.content().text.trim();
    if (!name || this.ingressState.connections?.[name]) return;
    const connection = { provider: "gitlab", enabled: true };
    this.ingressState = { ...this.ingressState, connections: { ...(this.ingressState.connections ?? {}), [name]: connection } };
    this.ensureIngressInputs();
    this.saveIngress({ connection: name, value: connection }, cx);
    this.newConnection.set_value("");
  }

  addSource(cx) {
    const name = this.newSource.content().text.trim();
    if (!name || this.ingressState.sources?.[name]) return;
    const source = {
      connection: Object.keys(this.ingressState.connections ?? {})[0] ?? "",
      kinds: ["merge_request"], states: ["opened"], every: "60s", space: this.pullSpace ?? "", enabled: true,
    };
    this.ingressState = { ...this.ingressState, sources: { ...(this.ingressState.sources ?? {}), [name]: source } };
    this.ensureIngressInputs();
    this.saveIngress({ source: name, value: source }, cx);
    this.newSource.set_value("");
  }

  /** A key the page mints: the service keeps only its hash, and this is the one time it is shown. */
  mintAppKey() {
    const bytes = new Uint8Array(24);
    if (typeof crypto === "undefined" || !crypto.getRandomValues) {
      throw new Error("this window cannot mint a key; run: collie app create <name> --space <id>");
    }
    crypto.getRandomValues(bytes);
    // Hex, not base64url: the window's Buffer does not know that encoding.
    return `collie_sk_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }

  createApp(cx) {
    const space = this.pushSpace ?? this.liveSpaces()[0]?.id ?? null;
    if (!space) { this.appError = "pick a Space first"; cx.notify(); return; }
    let key;
    try { key = this.mintAppKey(); } catch (error) { this.appError = String(error?.message ?? error); cx.notify(); return; }
    this.appError = null;
    const apps = this.ingressState.apps ?? {};
    const typed = this.newApp.content().text.trim();
    if (typed && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(typed)) {
      this.appError = "an app name is letters, digits, . _ or -, and starts with a letter or digit";
      cx.notify();
      return;
    }
    if (typed && apps[typed]) { this.appError = `app ${typed} already exists`; cx.notify(); return; }
    let name = typed;
    if (!name) {
      name = "app_1";
      for (let n = 1; apps[name]; n += 1) name = `app_${n + 1}`;
    }
    this.appKeys[name] = key;
    this.ingressState = { ...this.ingressState, apps: { ...apps, [name]: { key_prefix: key.slice(0, 16), space, enabled: true } } };
    this.saveIngress({ app: name, value: { key, space } }, cx);
    this.newApp.set_value("");
    cx.notify();
  }

  removeApp(name, cx) {
    const apps = { ...(this.ingressState.apps ?? {}) };
    delete apps[name];
    delete this.appKeys[name];
    this.ingressState = { ...this.ingressState, apps };
    this.saveIngress({ app: name, value: null }, cx);
    cx.notify();
  }

  /** Copy, and say so: the icon becomes a check and the word shows for a moment. */
  copy(text, id, cx) {
    cx.write_to_clipboard(text);
    this.copied = id;
    cx.timer.after(1200, (cx) => { if (this.copied === id) { this.copied = null; cx.notify(); } });
  }




  /** The shared copy action, with this page's "just copied" state. */
  copyAction(id, text, { word = true } = {}) {
    return copyButton(id, text, { done: this.copied === id, onCopy: (cx) => this.copy(text, id, cx), word });
  }

  /** The key action on an app row: copy the key this page holds, or offer to mint a new one. */
  appKeyAction(t, name, key) {
    return key
      ? this.copyAction(`app-copy-${name}`, key)
      : iconButton(`app-copy-${name}`, "mods/collie-chrome/copy.svg", (cx) => { this.rotateApp = name; cx.notify(); });
  }

  /** Collie keeps a hash, so an old key cannot be shown again: minting a new one is the only way. */
  rotateDialog(t) {
    const name = this.rotateApp;
    return div().absolute().inset_0().flex().items_center().justify_center().bg(t.background)
      .child(v_flex().id("rotate-confirm").w(440).rounded(12).border_1().border_color(t.border).bg(t.popover).p(18).gap(8)
        .on_click((_e, c) => c.stop_propagation())
        .child(div().text_size(TEXT.title).font_semibold().text_color(t.foreground)
          .child(copyable(`重新生成 ${name} 的 key？`, { size: TEXT.title, color: t.foreground })))
        .child(div().text_size(TEXT.label).line_height("18px").text_color(t.muted)
          .child(copyable("Collie 只保存 key 的 hash，旧的 key 取不回来。重新生成后旧 key 立即失效，正在使用它的接入会收到 401。", { size: TEXT.label, color: t.muted })))
        .child(div().h(8))
        .child(dialogFooter({
          onCancel: (_e, cx) => { this.rotateApp = null; cx.notify(); },
          primary: { id: "rotate-confirm-yes", label: "重新生成", kind: "danger", onClick: (_e, cx) => this.rotateKey(name, cx) },
        })));
  }

  rotateKey(name, cx) {
    let key;
    try { key = this.mintAppKey(); } catch (error) { this.appError = String(error?.message ?? error); this.rotateApp = null; cx.notify(); return; }
    const apps = { ...(this.ingressState.apps ?? {}) };
    this.appKeys[name] = key;
    this.ingressState = { ...this.ingressState, apps: { ...apps, [name]: { ...(apps[name] ?? {}), key_prefix: key.slice(0, 16) } } };
    this.rotateApp = null;
    this.saveIngress({ app: name, value: { key } }, cx);
    cx.notify();
  }

  /** A section of a page: the title, its rows, and New. */
  sectionLabel(t, title, right = null) {
    return h_flex().w_full().pt(14).pb(4).items_center().gap(8)
      .child(div().flex_1().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(title, { size: TEXT.body, color: t.foreground })))
      .when(Boolean(right), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(right, { color: t.dim }))));
  }

  pollNow(name, cx) {
    this.saveIngress({ poll: name }, cx);
  }

  spaceOfRepo(source, repo) {
    return source.space_map?.[repo] || source.space || null;
  }

  routedRepos(source, spaceId) {
    return (source.repos ?? []).filter((repo) => this.spaceOfRepo(source, repo) === spaceId);
  }

  unmappedRepos(sources) {
    const out = [];
    for (const [, source] of sources) {
      for (const repo of source.repos ?? []) if (!this.spaceOfRepo(source, repo) && !out.includes(repo)) out.push(repo);
    }
    return out;
  }

  field(t, label, state, hint = null) {
    return v_flex().gap(3).py(7).child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(label, { color: t.dim })))
      .child(div().w(320).child(Input.new(state)))
      .when(Boolean(hint), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(hint, { color: t.dim }))));
  }

  /** What a person has to do outside Collie before a connection can read anything. */
  connectionGuide(t) {
    return v_flex().w_full().gap(6).py(10)
      .child(div().text_size(TEXT.body).text_color(t.foreground).child(copyable("How to connect a GitLab instance", { size: TEXT.body, color: t.foreground })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("1. In GitLab, create a read-only token with the read_api scope.", { color: t.dim })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("2. Put it in Collie's vault: collie secret set <name>. The page shows names, never values; collie secret list shows what exists.", { color: t.dim })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("3. Add the connection below (API base URL + that name), then a source (repositories, kinds, interval, Space mapping) and press Poll now.", { color: t.dim })));
  }

  spaceHint() {
    const ids = (spaces() ?? []).map((space) => space.id).filter(Boolean);
    return ids.length ? `known Spaces: ${ids.join(", ")}` : null;
  }

  connectionCard(t, name, connection) {
    const inputs = this.connectionInputs[name];
    return v_flex().w_full().py(10).border_b(1).border_color(t.border)
      .child(h_flex().w_full().items_center().gap(10)
        .child(div().flex_1().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(name, { size: TEXT.body, color: t.foreground })))
        .child(iconButton(`connection-remove-${name}`, "mods/collie-chrome/x.svg", (cx) => this.removeConnection(name, cx))))
      .when(Boolean(inputs), (el) => el
        .child(this.field(t, "Provider", inputs.provider, "gitlab for now; GitHub comes next"))
        .child(this.field(t, "API base URL", inputs.apiBase, "for example https://git.n.xiaomi.com/api/v4"))
        .child(this.field(t, "Token ref (vault)", inputs.token, "a name in the vault: collie secret set <name>")));
  }

  sourceCard(t, name, source, spaceId = null, record = null) {
    const inputs = this.sourceInputs[name];
    const seen = record ?? this.ingressState.activity?.sources?.[name] ?? null;
    const counts = seen?.counts ?? {};
    const status = seen
      ? `last poll ${seen.last_polled_at ?? "never"} · accepted ${counts.accepted ?? 0} · merged ${counts.merged ?? 0} · duplicate ${counts.duplicate ?? 0} · refused ${counts.refused ?? 0}`
      : "not polled yet";
    const routed = spaceId ? this.routedRepos(source, spaceId) : [];
    const how = source.space_map && routed.some((repo) => source.space_map[repo] === spaceId) ? "space_map" : "default space";
    return v_flex().w_full().py(10).border_b(1).border_color(t.border)
      .child(h_flex().w_full().items_center().gap(10)
        .child(div().flex_1().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(name, { size: TEXT.body, color: t.foreground })))
        .child(button(`ingress-poll-${name}`, "Poll now", { kind: "secondary", onClick: (_e, cx) => this.pollNow(name, cx) }))
        .child(iconButton(`source-remove-${name}`, "mods/collie-chrome/x.svg", (cx) => this.removeSource(name, cx))))
      .child(div().py(4).text_size(TEXT.label).text_color(t.dim).child(copyable(status, { size: TEXT.label, color: t.dim })))
      .when(Boolean(spaceId), (el) => el.child(div().pb(4).text_size(TEXT.label).text_color(t.dim)
        .child(copyable(`→ this Space: ${routed.join(", ") || "—"} (${how})`, { size: TEXT.label, color: t.dim }))))
      .when(Boolean(seen?.last_error), (el) => el.child(div().pb(4).text_size(TEXT.label).text_color(t.ansi1).child(copyable(`error: ${seen.last_error}`, { size: TEXT.label, color: t.ansi1 }))))
      .when(Boolean(inputs), (el) => el
        .child(this.field(t, "Connection", inputs.connection, "the name of a connection above"))
        .child(this.field(t, "Kinds", inputs.kinds, "merge_request, issue"))
        .child(this.field(t, "Repositories", inputs.repos, "group/project, group/other"))
        .child(this.field(t, "States", inputs.states, "opened, closed, all"))
        .child(this.field(t, "Every", inputs.every, "60s, 2m — the read window is two intervals, never under five minutes"))
        .child(this.field(t, "Default space", inputs.space, this.spaceHint()))
        .child(this.field(t, "Space map", inputs.map, "repo=space, repo=space — an unmapped repository is refused")));
  }

  appRow(t, name, app, record = null) {
    const key = this.appKeys[name] ?? null;
    const counts = record?.counts ?? {};
    const rest = record
      ? `last event ${record.last_event_at ?? "never"} · accepted ${counts.accepted ?? 0} · duplicate ${counts.duplicate ?? 0} · refused ${counts.refused ?? 0}`
      : null;
    return h_flex().w_full().gap(8).py(8).border_b(1).border_color(t.border).items_center()
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(name, { size: TEXT.body, color: t.foreground })))
        .child(h_flex().gap(6).items_center()
          .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("sk-************", { color: t.dim, mono: true })))
          .child(this.appKeyAction(t, name, key))
          .when(Boolean(rest), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).truncate().child(copyable(rest, { color: t.dim })))))
        .when(Boolean(record?.last_error), (el) => el.child(div().text_size(TEXT.label).text_color(t.ansi1).child(copyable(`error: ${record.last_error}`, { color: t.ansi1 })))))
      .child(iconButton(`app-remove-${name}`, "mods/collie-chrome/x.svg", (cx) => this.removeApp(name, cx)));
  }

  /** A section of a page: the title, its rows, and New. */
  sectionLabel(t, title, right = null) {
    return h_flex().w_full().pt(14).pb(4).items_center().gap(8)
      .child(div().flex_1().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(title, { size: TEXT.body, color: t.foreground })))
      .when(Boolean(right), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(right, { color: t.dim }))));
  }

  pollNow(name, cx) {
    this.saveIngress({ poll: name }, cx);
  }

  spaceOfRepo(source, repo) {
    return source.space_map?.[repo] || source.space || null;
  }

  routedRepos(source, spaceId) {
    return (source.repos ?? []).filter((repo) => this.spaceOfRepo(source, repo) === spaceId);
  }

  unmappedRepos(sources) {
    const out = [];
    for (const [, source] of sources) {
      for (const repo of source.repos ?? []) if (!this.spaceOfRepo(source, repo) && !out.includes(repo)) out.push(repo);
    }
    return out;
  }

  field(t, label, state, hint = null) {
    return v_flex().gap(3).py(7).child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(label, { color: t.dim })))
      .child(div().w(320).child(Input.new(state)))
      .when(Boolean(hint), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(hint, { color: t.dim }))));
  }

  /** What a person has to do outside Collie before a connection can read anything. */
  connectionGuide(t) {
    return v_flex().w_full().gap(6).py(10)
      .child(div().text_size(TEXT.body).text_color(t.foreground).child(copyable("How to connect a GitLab instance", { size: TEXT.body, color: t.foreground })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("1. In GitLab, create a read-only token with the read_api scope.", { size: TEXT.label, color: t.dim })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("2. Put it in Collie's vault: collie secret set <name>. The page shows names, never values; collie secret list shows what exists.", { size: TEXT.label, color: t.dim })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("3. Add the connection below (API base URL + that name), then a source (repositories, kinds, interval, Space mapping) and press Poll now.", { size: TEXT.label, color: t.dim })));
  }

  spaceHint() {
    const ids = (spaces() ?? []).map((space) => space.id).filter(Boolean);
    return ids.length ? `known Spaces: ${ids.join(", ")}` : null;
  }

  connectionCard(t, name, connection) {
    const inputs = this.connectionInputs[name];
    return v_flex().w_full().py(10).border_b(1).border_color(t.border)
      .child(h_flex().w_full().items_center().gap(10)
        .child(div().flex_1().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(name, { size: TEXT.body, color: t.foreground })))
        .child(iconButton(`connection-remove-${name}`, "mods/collie-chrome/x.svg", (cx) => this.removeConnection(name, cx))))
      .when(Boolean(inputs), (el) => el
        .child(this.field(t, "Provider", inputs.provider, "gitlab for now; GitHub comes next"))
        .child(this.field(t, "API base URL", inputs.apiBase, "for example https://git.n.xiaomi.com/api/v4"))
        .child(this.field(t, "Token ref (vault)", inputs.token, "a name in the vault: collie secret set <name>")));
  }

  sourceCard(t, name, source, spaceId = null, record = null) {
    const inputs = this.sourceInputs[name];
    const seen = record ?? this.ingressState.activity?.sources?.[name] ?? null;
    const counts = seen?.counts ?? {};
    const status = seen
      ? `last poll ${seen.last_polled_at ?? "never"} · accepted ${counts.accepted ?? 0} · merged ${counts.merged ?? 0} · duplicate ${counts.duplicate ?? 0} · refused ${counts.refused ?? 0}`
      : "not polled yet";
    const routed = spaceId ? this.routedRepos(source, spaceId) : [];
    const how = source.space_map && routed.some((repo) => source.space_map[repo] === spaceId) ? "space_map" : "default space";
    return v_flex().w_full().py(10).border_b(1).border_color(t.border)
      .child(h_flex().w_full().items_center().gap(10)
        .child(div().flex_1().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(name, { size: TEXT.body, color: t.foreground })))
        .child(button(`ingress-poll-${name}`, "Poll now", { kind: "secondary", onClick: (_e, cx) => this.pollNow(name, cx) }))
        .child(iconButton(`source-remove-${name}`, "mods/collie-chrome/x.svg", (cx) => this.removeSource(name, cx))))
      .child(div().py(4).text_size(TEXT.label).text_color(t.dim).child(copyable(status, { size: TEXT.label, color: t.dim })))
      .when(Boolean(spaceId), (el) => el.child(div().pb(4).text_size(TEXT.label).text_color(t.dim)
        .child(copyable(`→ this Space: ${routed.join(", ") || "—"} (${how})`, { size: TEXT.label, color: t.dim }))))
      .when(Boolean(seen?.last_error), (el) => el.child(div().pb(4).text_size(TEXT.label).text_color(t.ansi1).child(copyable(`error: ${seen.last_error}`, { size: TEXT.label, color: t.ansi1 }))))
      .when(Boolean(inputs), (el) => el
        .child(this.field(t, "Connection", inputs.connection, "the name of a connection above"))
        .child(this.field(t, "Kinds", inputs.kinds, "merge_request, issue"))
        .child(this.field(t, "Repositories", inputs.repos, "group/project, group/other"))
        .child(this.field(t, "States", inputs.states, "opened, closed, all"))
        .child(this.field(t, "Every", inputs.every, "60s, 2m — the read window is two intervals, never under five minutes"))
        .child(this.field(t, "Default space", inputs.space, this.spaceHint()))
        .child(this.field(t, "Space map", inputs.map, "repo=space, repo=space — an unmapped repository is refused")));
  }

  exampleBox(t, id, state, text, note) {
    if (state.value() !== text) state.set_value(text);
    return v_flex().gap(8)
      .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable("Example request", { size: TEXT.body, color: t.foreground })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(note, { color: t.dim })))
      .child(div().relative().w_full().h(200).rounded(RADIUS.control).border_1().border_color(t.border).bg(t.raised).p(8)
        .child(Editor.new(state).w_full().h_full())
        .child(div().absolute().top(2).right(2).child(this.copyAction(`${id}-copy`, text, { word: false }))));
  }

  /** The Space a page filters by, and its id: the control in its row, the list under it, one rule below. */
  scopeGroup(t, prefix, list, picked, open, onToggle, onPick) {
    const copy = this.copyAction(`${prefix}-space-copy`, picked?.id ?? "");
    return v_flex().gap(6).pb(8).border_b(1).border_color(t.border)
      .child(h_flex().w_full().gap(8).pt(10).items_center()
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable("Applies to", { size: TEXT.body, color: t.foreground })))
        .child(this.spaceControl(t, `${prefix}-scope`, picked, open, false, onToggle)))
      .when(open, (el) => el.child(this.spaceList(t, `${prefix}-scope`, list, picked, false, onPick)))
      .child(h_flex().w_full().gap(16).py(4).items_center()
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable("Space id", { size: TEXT.body, color: t.foreground })))
          .child(div().text_size(TEXT.label).text_color(t.dim).truncate().child(copyable(picked?.folder ?? "no Space", { color: t.dim }))))
        .child(h_flex().gap(8).items_center()
          .child(div().font_family("JetBrains Mono").text_size(TEXT.id).text_color(t.foreground).child(copyable(picked?.id ?? "—", { size: TEXT.id, color: t.foreground, mono: true })))
          .when(Boolean(picked), (el) => el.child(copy))));
  }

  /** The tabs and the code box, under one rule: what follows is an example, not more settings. */
  exampleSection(t, tabs, box) {
    return v_flex().mt(16).pt(16).border_t(1).border_color(t.border)
      .child(h_flex().gap(4).pb(8).children(tabs))
      .child(box);
  }

  /** CLI and HTTP, the two ways an app sends an event: the same recipe, one tab each. */
  examples(t, app, listener, spaceId) {
    const key = app ? `${app.key_prefix ?? "collie_sk_"}…` : "<key>";
    const url = listener ? `http://${listener.host}:${listener.port}/v1/ingress` : "http://127.0.0.1:8787/v1/ingress";
    const envelope = `{"source":"im","event":"im.message","native_id":"om_1","subject":"…","space":"${spaceId}"}`;
    const text = this.exampleTab === "http"
      ? [`export COLLIE_INGRESS_KEY=${key}`, `curl -X POST ${url} -H "Authorization: Bearer $COLLIE_INGRESS_KEY" -H 'content-type: application/json' --data @event.json`, ``, `# event.json`, envelope].join("\n")
      : [`export COLLIE_INGRESS_KEY=${key}`, `collie intake event --file event.json --token-env COLLIE_INGRESS_KEY`, ``, `# event.json`, envelope].join("\n");
    return this.exampleSection(t, [
      this.editorTab(t, "cli", "CLI", this.exampleTab === "cli", null, { prefix: "example-tab", onPick: (id, c) => { this.exampleTab = id; c.notify(); } }),
      this.editorTab(t, "http", "HTTP", this.exampleTab === "http", null, { prefix: "example-tab", onPick: (id, c) => { this.exampleTab = id; c.notify(); } }),
    ], this.exampleBox(t, "push-example", this.exampleState, text,
        app ? "按这个 app 的 key 前缀与这个 Space 填好。" : "还没有 app:这是模板,创建后会把 key 前缀与 Space 填进来。"));
  }

  /** Pull's example: the request the service will make for this Space's first source, and the Event it becomes. */
  pullExamples(t, source, connection, spaceId) {
    const base = String(connection?.api_base_url ?? "https://<host>/api/v4").replace(/\/+$/, "");
    const repo = source?.repos?.[0] ?? "<group/project>";
    const kind = source?.kinds?.[0] ?? "merge_request";
    const path = kind === "issue" ? "issues" : "merge_requests";
    const state = source?.states?.[0] ?? "opened";
    const every = /^(\d+)(ms|s|m|h)$/.exec(String(source?.every ?? "60s").trim());
    const unit = { ms: 1, s: 1000, m: 60000, h: 3600000 }[every?.[2] ?? "s"] ?? 1000;
    const lookback = Math.max(Number(every?.[1] ?? 60) * unit * 2, 300000);
    const since = new Date(Date.now() - lookback).toISOString();
    const url = `${base}/projects/${encodeURIComponent(repo)}/${path}?state=${state}&updated_after=${encodeURIComponent(since)}&order_by=updated_at&sort=desc&per_page=50`;
    const credential = connection?.token_ref ? `<vault: ${connection.token_ref}>`
      : connection?.token_env ? `<env: ${connection.token_env}>` : "<token>";
    const request = [`GET ${url}`, `PRIVATE-TOKEN: ${credential}`, `Accept: application/json`].join("\n");
    const objectKind = kind === "issue" ? "issue" : "mr";
    const objectId = kind === "issue" ? `${repo}#<iid>` : `${repo}!<iid>`;
    const event = [
      `{`,
      `  "id": "ev_<sha256>",`,
      `  "source": "gitlab",`,
      `  "key": "${objectId}@<updated_at>",`,
      `  "type": "${kind}.updated",`,
      `  "object": { "kind": "${objectKind}", "id": "${objectId}", "url": "<web_url>" },`,
      `  "revision": { "kind": "updated_at", "value": "<updated_at>" },`,
      `  "repo": { "path": "${repo}", "name": "${repo.split("/").pop()}", "url": "<origin>/${repo}.git" },`,
      `  "space_candidates": ["${spaceId}"]`,
      `}`,
    ].join("\n");
    const text = this.pullExampleTab === "event" ? event : request;
    return this.exampleSection(t, [
      this.editorTab(t, "request", "Request", this.pullExampleTab === "request", null, { prefix: "pull-example-tab", onPick: (id, c) => { this.pullExampleTab = id; c.notify(); } }),
      this.editorTab(t, "event", "Event", this.pullExampleTab === "event", null, { prefix: "pull-example-tab", onPick: (id, c) => { this.pullExampleTab = id; c.notify(); } }),
    ], this.exampleBox(t, "pull-example", this.pullExampleState, text,
        source ? "这是 service 下一轮真会发的请求(窗口 = 两倍间隔,不低于五分钟);Event 是它读回来后落进这个 Space 的样子。"
          : "这个 Space 还没有 source:这是模板,加了 source 后会填进真实仓库、连接与 Space。"));
  }

  saveIngress(patch, cx) {
    this.queueSave("ingress", async (cx) => {
      const path = await this.queueWrites([{ kind: "ingress", ...patch }]);
      this.reloadWhenApplied(cx, (cx) => this.readSnapshotState(cx), 20, path);
    }, cx);
  }

  removeSource(name, cx) {
    const sources = { ...(this.ingressState.sources ?? {}) };
    delete sources[name];
    delete this.sourceInputs[name];
    this.ingressState = { ...this.ingressState, sources };
    this.saveIngress({ source: name, value: null }, cx);
    cx.notify();
  }

  removeConnection(name, cx) {
    const connections = { ...(this.ingressState.connections ?? {}) };
    delete connections[name];
    delete this.connectionInputs[name];
    this.ingressState = { ...this.ingressState, connections };
    this.saveIngress({ connection: name, value: null }, cx);
    cx.notify();
  }

  close() { closeOverlay(props().overlay); }

  row(t, title, about, control, under = null) {
    return v_flex().w_full().gap(10).py(12).border_b(1).border_color(t.border)
      .child(h_flex().w_full().gap(16).items_center()
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(title, { size: TEXT.body, color: t.foreground })))
          .child(div().text_size(TEXT.label).line_height("17px").text_color(t.dim).child(copyable(about, { color: t.dim })))
          .when(Boolean(under), (el) => el.child(under)))
        .child(div().flex_none().child(control)));
  }

  heading(t, title, about = null) {
    return v_flex().pb(8).gap(4)
      .child(div().text_size(TEXT.title).font_semibold().text_color(t.foreground).child(copyable(title, { size: TEXT.title, color: t.foreground })))
      .when(Boolean(about), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(about, { color: t.dim }))));
  }

  roleSummary(t, id) {
    const text = id === "coordinator" ? {
      purpose: "负责看消息、判断下一步，并把要做的事交给执行的人。",
      duties: ["看外部消息或你的话", "判断是新建事情、继续已有事情，还是先问你", "把要做的事交给负责执行的人", "需要你决定时向你确认"],
      not: ["不直接写代码", "不审查、不验证", "不替你接受结果"],
    } : id === "driver" ? {
      purpose: "负责把一件任务做完，并按需要找其他人帮忙。",
      duties: ["读懂任务说明和工作方式", "自己完成，或找适合的人协作", "把结果整理好交回来"],
      not: ["不修改系统规则", "不替你做最终决定", "不跨项目协调"],
    } : null;
    if (!text) return v_flex();
    const list = (items) => v_flex().gap(3).children(items.map((item) => h_flex().gap(6).items_start()
      .child(div().w(8).flex_none().text_size(TEXT.label).text_color(t.dim).child(copyable("•", { size: TEXT.label, color: t.dim })))
      .child(div().flex_1().text_size(TEXT.label).line_height("17px").text_color(t.muted).child(item))));
    return v_flex().pb(12).gap(6)
      .child(div().text_size(TEXT.label).line_height("17px").text_color(t.muted).child(copyable(text.purpose, { size: TEXT.label, color: t.muted })))
      .child(v_flex().gap(3).child(div().text_size(TEXT.label).font_medium().text_color(t.foreground).child(copyable("它负责", { size: TEXT.label, color: t.foreground })))
        .child(list(text.duties)))
      .child(v_flex().gap(3).child(div().text_size(TEXT.label).font_medium().text_color(t.foreground).child(copyable("它不负责", { size: TEXT.label, color: t.foreground })))
        .child(list(text.not)));
  }

  makeCoord(role, profile) {
    const sel = choiceFor(profile, this.modelData);
    this.modelSigs.set(role, sel.model);
    return { sel, data: this.modelData };
  }

  roleCoord(role) {
    if (!this.modelData) return null;
    if (!this.runnerCoords.has(role)) this.runnerCoords.set(role, this.makeCoord(role, this.everywhereRole(role)));
    return this.runnerCoords.get(role);
  }

  /** This page's Runner tab writes Everywhere's layer, so it reads that layer and no other. */
  everywhereRole(role) {
    return this.roleRunners?.[role]?.value ?? {};
  }

  modelControl(t, role, coord) {
    if (this.modelError) return div().text_size(TEXT.label).text_color(t.ansi1).child(this.modelError);
    if (!coord) return div().text_size(TEXT.label).text_color(t.dim).child(copyable("Loading agents…", { size: TEXT.label, color: t.dim }));
    const agent = coord.sel.agent;
    const menu = coord.data.menus[agent] ?? { models: [] };
    const current = coord.sel.model && menu.models.find((item) => item.id === coord.sel.model);
    const open = this.modelMenu === role;
    return v_flex().gap(6)
      .child(h_flex().id(`model-${role}`).h(H.sm).px(8).gap(6).items_center().rounded(RADIUS.control)
        .border_1().border_color(t.input).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((e, cx) => {
          cx.stop_propagation();
          this.modelMenu = open ? null : role;
          cx.notify();
        })
        .child(div().min_w(110).max_w(220).truncate().text_size(TEXT.label).text_color(current ? t.foreground : t.dim)
          .child(copyable(current?.name ?? coord.sel.model ?? "CLI default", { size: TEXT.label, color: current ? t.foreground : t.dim })))
        .child(svg("mods/collie-chrome/chevron-down.svg").size(12).text_color(t.dim)))
      .when(open, (el) => el.child(v_flex().w_full().p(4).rounded(RADIUS.card)
        .border_1().border_color(t.border).bg(t.popover)
        .when(!menu.models.length, (x) => x.child(div().px(8).py(6).text_size(TEXT.label).text_color(t.dim).child(copyable("No models.", { size: TEXT.label, color: t.dim }))))
        .children(menu.models.map((item) => menuRow(`model-${role}-${item.id}`, item.name, {
          check: item.id === coord.sel.model,
          onClick: (_e, cx) => {
            coord.sel = { ...coord.sel, model: item.id };
            this.modelMenu = null;
            cx.notify();
          },
        })))));
  }

  syncModelChoices(cx) {
    for (const [role, coord] of [["coordinator", this.coordinatorCoord], ...this.runnerCoords.entries()]) {
      if (!coord) continue;
      const model = coord.sel.model;
      if (this.modelSigs.get(role) === model) continue;
      this.modelSigs.set(role, model);
      if (role === "coordinator") this.saveCoordinator({ model: model ?? "default" }, cx);
      else this.saveRole(role, { model: model ?? "" }, cx);
    }
  }

  coordinator(t) {
    const current = this.coordinatorRunner.value ?? {};
    const coord = this.coordinatorCoord;
    return v_flex()
      .child(this.heading(t, "Coordinator", "系统固定，不能改；这里只调整它怎么运行。"))
      .child(this.roleSummary(t, "coordinator"))
      .child(this.row(t, "工具", "运行 Coordinator 时使用的工具。",
        segmented("coordinator-agent", AGENTS, coord?.sel.agent ?? current.cli ?? "claude", (cli, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, agent: cli };
          this.modelMenu = null;
          this.saveCoordinator({ cli }, cx);
        })))
      .child(this.row(t, "模型", "使用工具默认模型，或指定一个模型。",
        this.modelControl(t, "coordinator", coord)))
      .child(this.row(t, "思考强度", "每次判断时投入多少思考。",
        segmented("coordinator-effort", EFFORTS, coord?.sel.effort ?? current.effort ?? "high", (effort, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, effort };
          this.saveCoordinator({ effort }, cx);
        }, { size: "lg" })))
      .child(this.row(t, "权限", "Coordinator 默认可以做什么。",
        segmented("coordinator-perm", [["auto", "Auto"], ["manual", "Ask"], ["acceptEdits", "Accept edits"]], coord?.sel.perm ?? current.perm ?? "auto",
          (perm, _e, cx) => {
            if (coord) coord.sel = { ...coord.sel, perm };
            this.saveCoordinator({ perm }, cx);
          })));
  }

  syncRunner(roleId) {
    this.runnerRole = roleId;
    this.modelMenu = null;
  }

  runnerRows(t, role) {
    const current = this.everywhereRole(role);
    const coord = this.roleCoord(role);
    return v_flex()
      .child(this.row(t, "工具", "执行这个角色时使用的工具。",
        segmented(`${role}-agent`, AGENTS, coord?.sel.agent ?? current.agent ?? "claude", (agent, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, agent };
          this.modelMenu = null;
          this.saveRole(role, { agent }, cx);
        })))
      .child(this.row(t, "模型", "使用工具默认模型，或指定一个模型。",
        this.modelControl(t, role, coord)))
      .child(this.row(t, "思考强度", "执行这个角色时投入多少思考。",
        segmented(`${role}-effort`, EFFORTS, coord?.sel.effort ?? current.effort ?? "high", (effort, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, effort };
          this.saveRole(role, { effort }, cx);
        }, { size: "lg" })));
  }

  driver(t) {
    return v_flex()
      .child(this.heading(t, "Driver", "系统固定，不能改；这里只调整它怎么运行。"))
      .child(this.roleSummary(t, "driver"))
      .child(this.runnerRows(t, "driver"));
  }

  /** The Task page: the picked scope, then the four Task fields. */
  taskSection(t) {
    const { picked, remote } = this.scopeState();
    return v_flex()
      .child(this.heading(t, "Task", "How tasks run in the scope you pick."))
      .child(this.scopeHeader(t))
      .child(this.taskBody(t, picked, remote));
  }

  /** The Notify page: the same scope, and what reaches the person from it. */
  notifySection(t) {
    const { picked, remote } = this.scopeState();
    return v_flex()
      .child(this.heading(t, "Notify", "What reaches you, and where."))
      .child(this.scopeHeader(t))
      .child(this.notifyBody(t, picked, remote));
  }

  /** The picked Space, and whether this window may write here at all. */
  scopeState() {
    const list = this.liveSpaces();
    const picked = list.find((space) => space.id === this.scope) ?? null;
    // A Space that is gone (closed, or turned into a worktree) falls back to Everywhere.
    if (this.scope && !picked) { this.scope = null; this.loadWorkspace(this._cx); }
    const view = this.workspace;
    const remote = Boolean(picked?.machine) || Boolean(view?.pushed_from);
    const machine = picked?.machine ?? view?.pushed_from ?? null;
    return { list, picked, remote, machine };
  }

  /** "Applies to" and its hint lines: shared by the Task and Notify pages. */
  scopeHeader(t) {
    const { list, picked, remote, machine } = this.scopeState();
    return v_flex()
      .child(h_flex().w_full().gap(8).pt(10).items_center()
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable("Applies to", { size: TEXT.body, color: t.foreground })))
        .child(this.spaceControl(t, "workspace-scope", picked, this.scopeMenuOpen, true,
          () => { this.scopeMenuOpen = !this.scopeMenuOpen; }))
        .when(remote, (el) => el.child(div().flex_none().px(6).py(2).rounded(5).bg(t.raised)
          .text_size(TEXT.id).text_color(t.dim).child(copyable(`${machine} · read-only`, { size: TEXT.id, color: t.dim })))))
      .when(this.scopeMenuOpen, (el) => el.child(this.spaceList(t, "workspace-scope", list, picked, true,
        (scope, cx) => { this.scope = scope; this.scopeMenuOpen = false; this.loadWorkspace(cx); cx.notify(); })))
      .child(v_flex().pb(10).gap(3).border_b(1).border_color(t.border)
        .child(div().text_size(TEXT.label).line_height("17px").text_color(t.dim).child(picked
          ? "Only this space, on This computer. What it doesn't set is inherited from Everywhere."
          : "Every space, unless it sets its own."))
        .when(Boolean(picked?.folder), (el) => el.child(div().font_family("JetBrains Mono").text_size(TEXT.id)
          .text_color(t.dim).truncate().child(copyable(picked.folder, { size: TEXT.id, color: t.dim })))));
  }

  /** The closed Space control, as the file picker draws its own. */
  spaceControl(t, prefix, picked, open, withEverywhere, onToggle) {
    return h_flex().id(`${prefix}-pick`).h(H.sm).px(8).gap(6).items_center().rounded(RADIUS.control)
      .border_1().border_color(t.input).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); onToggle(); cx.notify(); })
      .child(div().min_w(110).max_w(220).truncate().text_size(TEXT.label).text_color(picked ? t.foreground : t.dim)
        .child(copyable(picked ? picked.name ?? picked.id : withEverywhere ? "Everywhere" : "Pick a Space", { color: picked ? t.foreground : t.dim })))
      .child(svg("mods/collie-chrome/chevron-down.svg").size(12).text_color(t.dim));
  }

  /** The expanded list: one row per Space, the picked one checked. */
  spaceList(t, prefix, list, picked, withEverywhere, onPick) {
    return v_flex().w_full().p(4).rounded(RADIUS.card).border_1().border_color(t.border).bg(t.popover)
      .when(withEverywhere, (rows) => rows.child(menuRow(`${prefix}-everywhere`, "Everywhere", {
        check: !picked, onClick: (_e, cx) => onPick(null, cx),
      })))
      .children(list.map((space) => menuRow(`${prefix}-${space.id}`, space.name ?? space.id, {
        hint: space.machine ?? null, check: space.id === picked?.id, onClick: (_e, cx) => onPick(space.id, cx),
      })));
  }

  /** The Workspace page's "Applies to": the control in its row, the list under it. */
  scopeMenu(t, list, picked) {
    const open = this.scopeMenuOpen;
    const onToggle = () => { this.scopeMenuOpen = !open; };
    const onPick = (scope, cx) => { this.scope = scope; this.scopeMenuOpen = false; this.loadWorkspace(cx); cx.notify(); };
    return v_flex().gap(6)
      .child(this.spaceControl(t, "workspace-scope", picked, open, true, onToggle))
      .when(open, (el) => el.child(this.spaceList(t, "workspace-scope", list, picked, true, onPick)));
  }

  /** The four Task fields, each with the value in force and the layer that holds it. */
  taskBody(t, picked, remote) {
    const view = this.workspaceBody(t);
    if (!view) return view;
    const tasks = view.tasks ?? {};
    const setWord = picked ? "Set for this space" : "Set for Everywhere";
    return v_flex().children(TASK_ROWS.map(([key, label, about, kind]) => {
      const resolved = tasks[key] ?? { value: "", source: "default", own: false };
      const control = kind === "number"
        ? this.stepper(t, {
          id: `ws-${key}`, value: resolved?.value, min: 1, step: 1, remote,
          onChange: (value, cx) => this.writeSetting({ key, value }, cx),
        })
        : remote ? div().w(260).text_size(TEXT.body).text_color(t.muted).whitespace_normal()
          .child(copyable(String(resolved?.value ?? "") || "—", { size: TEXT.body, color: t.muted }))
        : kind === "multiline" ? div().w(320).child(Textarea.new(this.taskInput(key)).w_full().text_size(TEXT.body))
          : div().w(260).child(Input.new(this.taskInput(key)));
      return this.row(t, label, about, control, this.provenance(t, {
        id: `ws-${key}`, resolved, setWord, remote,
        onReset: (cx) => this.writeSetting({ key, value: null }, cx),
      }));
    }));
  }

  /** The two Notify fields, each with the value in force and the layer that holds it. */
  notifyBody(t, picked, remote) {
    const view = this.workspaceBody(t);
    if (!view) return view;
    const notify = view.notify ?? {};
    const setWord = picked ? "Set for this space" : "Set for Everywhere";
    return v_flex().children(NOTIFY_ROWS.map(([key, label, about, kind]) => {
      const resolved = notify[key] ?? { value: null, source: "default", own: false };
      const control = kind === "level"
        ? segmented(`ws-notify-${key}`, [["all", "All"], ["needs_me", "Needs me"], ["off", "Off"]],
          String(resolved.value ?? "all"), (value, _e, cx) => this.writeSetting({ kind: "notify", key, value }, cx),
          { disabled: remote })
        : toggleSwitch(`ws-notify-${key}`, resolved.value !== false,
          (on, _e, cx) => this.writeSetting({ kind: "notify", key, value: on }, cx), { disabled: remote });
      return this.row(t, label, about, control, this.provenance(t, {
        id: `ws-notify-${key}`, resolved, setWord, remote,
        onReset: (cx) => this.writeSetting({ kind: "notify", key, value: null }, cx),
      }));
    }));
  }

  /** The values in force for the picked scope, or the page's own error and loading lines. */
  workspaceBody(t) {
    if (this.workspaceError) {
      return div().py(12).text_size(TEXT.label).text_color(t.ansi1).child(this.workspaceError);
    }
    if (!this.workspace) return div().py(12).text_size(TEXT.label).text_color(t.dim).child(copyable("Loading settings…", { size: TEXT.label, color: t.dim }));
    return this.workspace;
  }

  /** Under a row: the layer that holds the value, or where it is inherited from. */
  provenance(t, { id, resolved, setWord, remote, onReset }) {
    const own = Boolean(resolved?.own);
    const source = SOURCE_WORD[resolved?.source ?? "default"] ?? "Everywhere";
    if (!own) return div().text_size(TEXT.label).text_color(t.dim).child(copyable(`Inherited from ${source}`, { size: TEXT.label, color: t.dim }));
    if (remote) return div().text_size(TEXT.label).text_color(t.dim).child(copyable(setWord, { size: TEXT.label, color: t.dim }));
    return h_flex().gap(4).items_center().text_size(TEXT.label).text_color(t.dim)
      .child(copyable(`${setWord} ·`, { size: TEXT.label, color: t.dim }))
      .child(link(`${id}-reset`, "Reset", (_e, cx) => onReset(cx)));
  }

  /** A stepper: −, the value in force, +. One step at a time, never outside its range. */
  stepper(t, { id, value, min = 1, max = null, step = 1, show = String, remote = false, onChange }) {
    const current = Number.isFinite(Number(value)) ? Number(value) : min;
    const clamp = (next) => Math.min(max ?? Infinity, Math.max(min, next));
    return h_flex().h(H.sm).gap(4).items_center()
      .child(button(`${id}-dec`, "−", { kind: "secondary", disabled: remote || current <= min,
        onClick: (_e, cx) => onChange(clamp(current - step), cx) }))
      .child(div().min_w(40).flex().justify_center().text_size(TEXT.body).text_color(t.foreground).child(copyable(show(current), { size: TEXT.body, color: t.foreground })))
      .child(button(`${id}-inc`, "+", { kind: "secondary", disabled: remote || current >= (max ?? Infinity),
        onClick: (_e, cx) => onChange(clamp(current + step), cx) }));
  }

  /** The Machines page: these rows are the same for every Space and every machine, so there is
   * nothing to pick. */
  machinesSection(t) {
    try {
      return this.machinesBody(t);
    } catch (error) {
      // A page that cannot be drawn says so here instead of leaving the window blank, and leaves
      // the reason in the log.
      const message = String(error?.message ?? error);
      this.pageLog(`machines render failed: ${message}`);
      return v_flex().py(12).gap(6)
        .child(div().text_size(TEXT.body).text_color(t.ansi1).child(copyable("The Machines page could not be drawn.", { size: TEXT.body, color: t.ansi1 })))
        .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(message, { size: TEXT.label, color: t.dim })));
    }
  }

  machinesBody(t) {
    const remote = Boolean(this.machines?.pushed_from);
    return v_flex()
      .child(div().pt(4).pb(10).text_size(TEXT.label).line_height("17px").text_color(t.dim).child(copyable("The same for every space.", { size: TEXT.label, color: t.dim })))
      .child(this.heading(t, "Machines"))
      .child(div().pb(8).text_size(TEXT.label).line_height("17px").text_color(t.dim).child(copyable("When new tasks wait, on every machine", { size: TEXT.label, color: t.dim })))
      .when(remote, (el) => el.child(div().pb(8).text_size(TEXT.label).line_height("17px").text_color(t.dim)
        .child(copyable(`${this.machines.pushed_from} holds this machine's settings file: change them where that machine's window is.`, { size: TEXT.label, color: t.dim }))))
      .child(this.machineBody(t, remote));
  }

  /** The five machine rows, then what this computer reports about itself. */
  machineBody(t, remote) {
    if (this.machinesError) {
      return div().py(12).text_size(TEXT.label).text_color(t.ansi1).child(this.machinesError);
    }
    const view = this.machines;
    if (!view) return div().py(12).text_size(TEXT.label).text_color(t.dim).child(copyable("Loading settings…", { size: TEXT.label, color: t.dim }));
    const limits = view.limits ?? {};
    const setWord = "Set for Everywhere";
    return v_flex()
      .child(v_flex().children(MACHINE_ROWS.map(([key, label, about, kind, min, max, step]) => {
        const resolved = limits[key] ?? { value: null, source: "default", own: false };
        return this.row(t, label, about, this.machineControl(t, { key, kind, resolved, min, max, step, remote }),
          this.provenance(t, {
            id: `ws-machine-${key}`, resolved, setWord, remote,
            onReset: (cx) => this.writeMachineSetting({ key, value: null }, cx),
          }));
      })))
      .child(this.healthBlock(t, view.health));
  }

  /** One machine row's control. A share of the cores is shown as a percentage and written back as a share. */
  machineControl(t, { key, kind, resolved, min, max, step, remote }) {
    const id = `ws-machine-${key}`;
    const value = resolved?.value;
    if (kind === "toggle") {
      return toggleSwitch(id, value !== false,
        (on, _e, cx) => this.writeMachineSetting({ key, value: on }, cx), { disabled: remote });
    }
    if (kind === "load") {
      return this.stepper(t, {
        id, value, min, max, step, remote,
        show: (current) => `${Math.round(current * 100)}%`,
        onChange: (next, cx) => this.writeMachineSetting({ key, value: next / 100 }, cx),
      });
    }
    if (kind === "gb") {
      return this.stepper(t, {
        id, value, min, max, step, remote,
        show: (current) => (current === 0 ? "Off" : `${current} GB`),
        onChange: (next, cx) => this.writeMachineSetting({ key, value: next }, cx),
      });
    }
    return this.stepper(t, {
      id, value, min, max, step, remote,
      show: (current) => `${current}%`,
      onChange: (next, cx) => this.writeMachineSetting({ key, value: next }, cx),
    });
  }

  /** What this computer reports about itself: three meters, or a plain line when it reports nothing. */
  healthBlock(t, health) {
    const head = v_flex().pt(18)
      .child(this.heading(t, "This computer"))
      .child(h_flex().w_full().py(10).items_center().justify_between()
        .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable("Health", { size: TEXT.body, color: t.foreground })))
        .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("Read just now", { size: TEXT.label, color: t.dim }))));
    if (!health) {
      return v_flex().child(head)
        .child(div().pb(10).text_size(TEXT.label).text_color(t.dim).child(copyable("Health unavailable", { size: TEXT.label, color: t.dim })));
    }
    const gb = (bytes) => (Number(bytes) / 1024 ** 3).toFixed(1);
    const disks = Array.isArray(health.disks) ? health.disks : [];
    const disk = disks.find((item) => item.path === "home") ?? disks[0] ?? null;
    const meter = (label, pct, detail) => v_flex().w_full().gap(6).py(10).border_b(1).border_color(t.border)
      .child(h_flex().w_full().items_center().gap(16)
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(label, { size: TEXT.body, color: t.foreground })))
        .child(div().flex_1().h(6).rounded(3).bg(t.raised)
          .child(div().h_full().rounded(3).bg(t.accent).w(`${Math.min(100, Math.max(0, Number(pct) || 0))}%`)))
        .child(div().w(56).flex_none().text_right().text_size(TEXT.body).text_color(t.foreground).child(copyable(`${pct}%`, { size: TEXT.body, color: t.foreground }))))
      .child(div().pl(136).text_size(TEXT.label).text_color(t.dim).child(copyable(detail, { size: TEXT.label, color: t.dim })));
    return v_flex().child(head)
      .child(meter("CPU", health.cpu, `Load ${health.load} on ${health.cores} cores`))
      .child(meter("Memory", health.memory, `${gb(health.mem_used)} of ${gb(health.mem_total)} GB`))
      .child(meter("Disk", health.disk, disk ? `home ${disk.pct}% · ${disk.free_gb} GB free` : "—"));
  }

  diagnostics(t) {
    return v_flex()
      .child(this.heading(t, "Diagnostics", "Paths and service state; runtime data is not editable here."))
      .child(this.row(t, "Config directory", "Coordinator, roles, ingress and workspace configuration.",
        div().text_size(TEXT.label).text_color(t.dim).child(copyable("~/.config/collie", { size: TEXT.label, color: t.dim }))))
      .child(this.row(t, "State directory", "Ledger, queue, ingress snapshot, pending notifications and sockets.",
        div().text_size(TEXT.label).text_color(t.dim).child(copyable("~/.local/state/collie", { size: TEXT.label, color: t.dim }))))
      .child(this.row(t, "Event ingress", "Native POST /v1/ingress; external events are read from connections, never pushed.",
        div().text_size(TEXT.label).text_color(t.dim).child(copyable("service.sock", { size: TEXT.label, color: t.dim }))));
  }

  /** Pull: what Collie reads, grouped by the Space it reads into. */
  pullPage(t) {
    const list = this.liveSpaces();
    const picked = list.find((space) => space.id === this.pullSpace) ?? list[0] ?? null;
    if (picked && this.pullSpace !== picked.id) this.pullSpace = picked.id;
    const connections = Object.entries(this.ingressState.connections ?? {});
    const sources = Object.entries(this.ingressState.sources ?? {});
    const activity = this.ingressState.activity?.sources ?? {};
    const shown = sources.filter(([, source]) => this.routedRepos(source, picked?.id).length);
    const unmapped = this.unmappedRepos(sources);
    return v_flex()
      .child(this.heading(t, "Pull", "Collie 主动读外部系统;它们不向 Collie 推送。"))
      .child(this.scopeGroup(t, "pull", list, picked, this.pullScopeOpen,
        () => { this.pullScopeOpen = !this.pullScopeOpen; },
        (id, cx) => { this.pullSpace = id; this.pullScopeOpen = false; cx.notify(); }))
      .child(this.sectionLabel(t, "Connections", "所有 Space 共用"))
      .when(!connections.length, (el) => el.child(this.connectionGuide(t)))
      .children(connections.map(([name, connection]) => this.connectionCard(t, name, connection)))
      .child(h_flex().pt(8).gap(8).items_center()
        .child(div().w(180).child(Input.new(this.newConnection)))
        .child(button("ingress-add-connection", "New", { kind: "secondary", onClick: (_e, cx) => this.addConnection(cx) })))
      .child(this.sectionLabel(t, picked ? `Sources in ${picked.name ?? picked.id}` : "Sources"))
      .when(!shown.length, (el) => el.child(div().py(8).text_size(TEXT.label).text_color(t.dim).child(copyable("这个 Space 还没有 source。", { color: t.dim }))))
      .children(shown.map(([name, source]) => this.sourceCard(t, name, source, picked?.id ?? null, activity[name] ?? null)))
      .when(Boolean(unmapped.length), (el) => el.child(div().py(8).text_size(TEXT.label).text_color(t.dim)
        .child(copyable(`Unmapped: ${unmapped.join(", ")} — 没有 Space,会被拒绝并通知。`, { color: t.dim }))))
      .child(h_flex().pt(8).gap(8).items_center()
        .child(div().w(180).child(Input.new(this.newSource)))
        .child(button("ingress-add-source", "New", { kind: "secondary", onClick: (_e, cx) => this.addSource(cx) })))
      .child(this.pullExamples(t, shown[0]?.[1] ?? null,
        connections.find(([name]) => name === shown[0]?.[1]?.connection)?.[1] ?? null, picked?.id ?? "<space>"));
  }

  pushPage(t) {
    const list = this.liveSpaces();
    const picked = list.find((space) => space.id === this.pushSpace) ?? list[0] ?? null;
    if (picked && this.pushSpace !== picked.id) this.pushSpace = picked.id;
    const apps = Object.entries(this.ingressState.apps ?? {}).filter(([, app]) => app.space === picked?.id);
    const activity = this.ingressState.activity?.clients ?? {};
    const listener = this.ingressState.listener ?? null;
    const legacy = this.ingressState.legacy_clients ?? [];
    return v_flex()
      .child(this.heading(t, "Push", "任何 POST /v1/ingress 都要带 app key;没有 key 一律 401。"))
      .child(this.scopeGroup(t, "push", list, picked, this.pushScopeOpen,
        () => { this.pushScopeOpen = !this.pushScopeOpen; },
        (id, cx) => { this.pushSpace = id; this.pushScopeOpen = false; cx.notify(); }))
      .when(Boolean(legacy.length), (el) => el.child(div().py(8).text_size(TEXT.label).text_color(t.dim)
        .child(copyable(`Legacy clients: ${legacy.join(", ")} — 旧 token 已无法校验,用 app 重建后删掉 sources.json 里的 clients 段。`, { color: t.dim }))))
      .child(this.sectionLabel(t, "Apps"))
      .when(!apps.length, (el) => el.child(div().py(8).text_size(TEXT.label).text_color(t.dim).child(copyable("这个 Space 还没有 app。", { color: t.dim }))))
      .children(apps.map(([name, app]) => this.appRow(t, name, app, activity[name] ?? null)))
      .child(h_flex().w_full().gap(8).py(8).items_center()
        .child(div().w(200).flex_none().child(Input.new(this.newApp).w_full().text_size(TEXT.label)))
        .child(div().flex_1())
        .child(iconButton("ingress-add-app", "mods/collie-chrome/plus.svg", (cx) => this.createApp(cx))))
      .when(Boolean(this.appError), (el) => el.child(div().pb(6).text_size(TEXT.label).text_color(t.ansi1).child(copyable(`error: ${this.appError}`, { color: t.ansi1 }))))
      .child(this.examples(t, apps[0]?.[1] ?? null, listener, picked?.id ?? "<space>"));
  }

  topTab(t, id, label) {
    const on = this.tab === id;
    return div().id(`collie-settings-tab-${id}`).h(30).px(12).flex().items_center().rounded(RADIUS.card)
      .when(on, (el) => el.bg(t.raised))
      .cursor_pointer().hover((s) => s.bg(on ? t.raised : t.hover))
      .on_click((_e, cx) => {
        this.tab = id;
        this.section = id === "collaboration" ? "coordinator" : id === "ingress" ? "push" : id === "workspace" ? "task" : "diagnostics";
        if (id === "workspace") this.loadWorkspace(cx);
        cx.notify();
      })
      .child(div().text_size(TEXT.body).text_color(on ? t.foreground : t.muted).child(copyable(label, { size: TEXT.body, color: on ? t.foreground : t.muted })));
  }

  sidebar(t) {
    const item = (id, label, badge = null) => this.navItem(t, id, label, null, badge);
    if (this.tab === "ingress") return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border)
      .children([item("push", "Push"), item("pull", "Pull")]);
    if (this.tab === "workspace") return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border)
      .children([item("task", "Task"), item("notify", "Notify"), item("machines", "Machines")]);
    if (this.tab === "system") return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border).children([item("diagnostics", "Diagnostics")]);
    return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border)
      .child(div().px(8).pt(6).pb(4).text_size(TEXT.label).font_medium().text_color(t.dim).child(copyable("System", { size: TEXT.label, color: t.dim })))
      .child(item("coordinator", "Coordinator"))
      .child(item("driver", "Driver"))
      .child(div().h(1).mx(8).my(6).bg(t.border))
      .child(div().px(8).pt(2).pb(4).text_size(TEXT.label).font_medium().text_color(t.dim).child(copyable("User", { size: TEXT.label, color: t.dim })))
      .child(item("roles", "Roles"))
      .child(item("playbooks", "Playbooks"));
  }

  definitionFiles(kind) {
    return (kind === "roles" ? this.roles : this.playbooks).filter((item) => item.origin === "config").map((item) => item.file);
  }

  definitionDirectory(kind) {
    const first = this.definitionFiles(kind)[0];
    return first ? first.slice(0, first.lastIndexOf("/")) : `${home()}/.config/collie/${kind}`;
  }

  fileName(file) { return file?.split("/").at(-1) ?? ""; }

  openDefinition(kind, file, cx) {
    const generation = (this.definitionGeneration ?? 0) + 1;
    this.definitionGeneration = generation;
    this.picks[kind] = file;
    this.menu = null;
    this.doc = null;
    this.definitionError = null;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(file);
        if (generation !== this.definitionGeneration) return;
        if (text === null) throw new Error("file disappeared");
        const role = kind === "roles" ? this.roles.find((item) => item.file === file) : null;
        this.fileEditor.set_value(text);
        this.fileNameInput.set_value(this.fileName(file));
        this.viewTab = kind === "roles" ? "runner" : "prompt";
        this.confirmDelete = false;
        this.doc = { kind, file, original: text, roleId: role?.name ?? null };
        if (role) this.syncRunner(role.name);
      } catch (error) {
        if (generation === this.definitionGeneration) this.definitionError = String(error?.message ?? error);
      }
      cx.notify();
    });
  }

  // New is one file: a valid template is written, the service reloads it, and the whole file opens.
  /** A role or playbook file is written by the service; this page only queues it. */
  writeDefinition(payload, done, cx) {
    this.queueSave("definitions", async (cx) => {
      const path = await this.queueWrites([{ kind: "definition", ...payload }]);
      this.reloadWhenApplied(cx, async (cx) => {
        try {
          await done(cx);
          this.definitionError = null;
        } catch (error) { this.definitionError = String(error?.message ?? error); }
        this.flashSaved(cx);
        cx.notify();
      }, 20, path);
    }, cx);
  }

  flashSaved(cx) {
    this.savedAt = Date.now();
    cx.timer.after(2200, (cx) => { this.savedAt = 0; cx.notify(); });
  }

  createNewDefinition(kind, cx) {
    cx.spawn(async (cx) => {
      try {
        const base = kind === "roles" ? "role" : "playbook";
        const taken = new Set((kind === "roles" ? this.roles : this.playbooks).map((item) => item.name));
        let n = 1, id = `${base}-${n}`, path = definitionFile(home(), kind, id);
        while (taken.has(id) || await readTextFile(path) !== null) {
          n += 1;
          id = `${base}-${n}`;
          path = definitionFile(home(), kind, id);
        }
        this.writeDefinition({ file: kind, name: `${id}.md`, create: true, text: kind === "roles" ? blankRoleText(id) : blankPlaybookText(id) }, async (cx) => {
          await this.load();
          this.viewTab = kind === "roles" ? "runner" : "prompt";
          this.confirmDelete = false;
          this.openDefinition(kind, path, cx);
        }, cx);
      } catch (error) { this.definitionError = String(error?.message ?? error); }
      cx.notify();
    });
  }

  editorTab(t, id, label, on, cx, { prefix = "definition-tab", onPick = null } = {}) {
    return h_flex().id(`${prefix}-${id}`).h(30).px(12).gap(6).items_center().rounded(RADIUS.card).cursor_pointer()
      .text_size(TEXT.body).when(on, (el) => el.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((e, c) => { c.stop_propagation(); if (onPick) onPick(id, c); else this.viewTab = id; c.notify(); })
      .child(copyable(label, { size: TEXT.body, color: on ? t.foreground : t.muted }));
  }

  requestDelete(cx) {
    if (!this.doc) return;
    this.confirmDelete = true;
    cx.notify();
  }

  deleteDefinition(cx) {
    const doc = this.doc;
    if (!doc) return;
    this.confirmDelete = false;
    this.writeDefinition({ file: doc.kind, name: this.fileName(doc.file), text: null }, async (cx) => {
      this.doc = null;
      delete this.picks[doc.kind];
      this.fileEditor.set_value("");
      this.fileNameInput.set_value("");
      await this.load();
    }, cx);
  }

  deleteConfirm(t, cx) {
    const doc = this.doc;
    if (!doc) return div();
    const noun = doc.kind === "roles" ? "role" : "playbook";
    return div().absolute().inset_0().flex().items_center().justify_center().bg(t.background)
      .on_click((_e, c) => { c.stop_propagation(); this.confirmDelete = false; c.notify(); })
      .child(v_flex().id("delete-confirm").w(440).rounded(12).border_1().border_color(t.border).bg(t.popover).p(18).gap(8)
        .on_click((_e, c) => c.stop_propagation())
        .child(div().text_size(TEXT.title).font_semibold().text_color(t.foreground).child(copyable(`Delete ${noun}?`, { size: TEXT.title, color: t.foreground })))
        .child(div().text_size(TEXT.label).line_height("18px").text_color(t.muted)
          .child(copyable(`This removes ${this.fileName(doc.file)} from ~/.config/collie/${doc.kind}. It cannot be undone.`, { size: TEXT.label, color: t.muted })))
        .child(div().h(8))
        .child(dialogFooter({
          onCancel: (_e, cx) => { this.confirmDelete = false; cx.notify(); },
          primary: { id: "delete-confirm-yes", label: `Delete ${noun}`, onClick: (_e, cx) => this.deleteDefinition(cx) },
        })));
  }

  definitionEditor(t, kind, cx) {
    const doc = this.doc;
    if (!doc || doc.kind !== kind) return v_flex().pt(14).text_size(TEXT.label).text_color(t.dim)
      .child(copyable(`选择一个 ${kind === "roles" ? "role" : "playbook"}，或新建一个。`, { size: TEXT.label, color: t.dim }));
    const showRunner = kind === "roles" && Boolean(doc.roleId) && this.viewTab !== "prompt";
    const active = showRunner ? "runner" : "prompt";
    return v_flex().w_full().pt(14).gap(10)
      .child(h_flex().w_full().items_center().gap(8)
        .child(div().w(300).h(H.sm).flex_none().px(6).flex().items_center().rounded(RADIUS.control)
          .hover((s) => s.bg(t.hover)).child(Input.new(this.fileNameInput)))
        .child(div().flex_1())
        .when(Boolean(this.savedAt), (el) => el.child(this.saved()))
        .child(button("definition-delete", "Delete", { kind: "secondary", onClick: (_e, cx) => this.requestDelete(cx) }))
        .child(button("definition-cancel", "Cancel", { kind: "plain", onClick: (_e, cx) => { this.doc = null; this.definitionError = null; this.confirmDelete = false; cx.notify(); } }))
        .child(button("definition-save", "Save", { kind: "primary", onClick: (_e, cx) => this.saveDefinition(cx) })))
      .child(v_flex().gap(0)
        .child(h_flex().h(34).gap(2).items_end()
          .when(kind === "roles", (el) => el.child(this.editorTab(t, "runner", "Runner", active === "runner", cx)))
          .child(this.editorTab(t, "prompt", "Prompt", active === "prompt", cx)))
        .child(div().h(1).flex_none().mt(6).bg(t.border)))
      .when(active === "runner", (el) => el.child(v_flex().pt(12).pb(20)
        .child(this.runnerRows(t, doc.roleId))))
      .when(active === "prompt", (el) => el.child(v_flex().pt(12).pb(20)
        .child(div().w_full().rounded(RADIUS.card).border_1().border_color(t.input).bg(t.raised).p(8)
          .child(Textarea.new(this.fileEditor).w_full().h(440).text_size(TEXT.body)))))
      .when(this.definitionError, (el) => el.child(div().pt(2).text_size(TEXT.label).text_color(t.ansi1).child(this.definitionError)));
  }

  saveDefinition(cx) {
    const doc = this.doc;
    if (!doc) return;
    const text = this.fileEditor.value();
    let name = this.fileNameInput.content().text.trim();
    if (name && !name.endsWith(".md")) name += ".md";
    if (!text.trim()) { this.definitionError = "文件不能为空"; cx.notify(); return; }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(name) || name.includes("..")) {
      this.definitionError = "文件名只能包含字母、数字、点、-、_，并以 .md 结尾";
      cx.notify();
      return;
    }
    const from = this.fileName(doc.file);
    const file = `${doc.file.slice(0, doc.file.lastIndexOf("/"))}/${name}`;
    this.writeDefinition({ file: doc.kind, name, ...(from === name ? {} : { from }), text }, async (cx) => {
      this.doc = { ...this.doc, file, original: text };
      this.picks[doc.kind] = file;
      this.fileNameInput.set_value(name);
      await this.load();
      const role = doc.kind === "roles" ? this.roles.find((item) => item.file === file) : null;
      this.doc = { ...this.doc, roleId: role?.name ?? null };
      if (role) this.syncRunner(role.name);
    }, cx);
  }

  filePicker(t, kind, files, cx) {
    const key = kind;
    const picked = this.picks[key];
    const title = kind === "roles" ? "Roles" : "Playbooks";
    const open = this.menu === key;
    return v_flex().gap(6).py(10).border_b(1).border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(title, { size: TEXT.body, color: t.foreground })))
        .child(div().flex_1().min_w(0).text_size(TEXT.label).text_color(t.dim).child(copyable(this.definitionDirectory(kind), { size: TEXT.label, color: t.dim })))
        .child(h_flex().id(`pick-${key}`).h(H.sm).px(8).gap(6).items_center().rounded(RADIUS.control).border_1().border_color(t.input).bg(t.raised).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, c) => { c.stop_propagation(); this.menu = open ? null : key; c.notify(); })
          .child(div().min_w(110).max_w(220).truncate().text_size(TEXT.label).text_color(picked ? t.foreground : t.dim).child(copyable(picked ? this.fileName(picked) : "Select file", { size: TEXT.label, color: picked ? t.foreground : t.dim })))
          .child(svg("mods/collie-chrome/chevron-down.svg").size(12).text_color(t.dim)))
        .child(button(`new-${key}`, "New", { kind: "secondary", onClick: (_e, c) => this.createNewDefinition(kind, c) })))
      .when(open, (el) => el.child(v_flex().w_full().p(4).rounded(RADIUS.card).border_1().border_color(t.border).bg(t.popover)
        .when(!files.length, (x) => x.child(div().px(8).py(6).text_size(TEXT.label).text_color(t.dim).child(copyable("没有可显示的文件。", { size: TEXT.label, color: t.dim }))))
        .children(files.map((file) => menuRow(`pick-${key}-${file}`, this.fileName(file), { check: picked === file, onClick: (_e, c) => {
          this.openDefinition(kind, file, c); c.notify();
        } })))));
  }

  definitionPage(t, kind, cx) {
    const title = kind === "roles" ? "Roles" : "Playbooks";
    const label = kind === "roles" ? "角色" : "工作流程";
    return v_flex()
      .child(this.heading(t, title, `用户级${label}全部存放在 ~/.config/collie/${kind}；可以直接编辑或新建。`))
      .child(this.filePicker(t, kind, this.definitionFiles(kind), cx))
      .child(this.definitionEditor(t, kind, cx));
  }

  navItem(t, id, label, icon = null, badge = null) {
    const on = this.section === id;
    return h_flex().id(`collie-settings-${id}`).h(30).gap(8).px(8).flex_none().items_center().rounded(RADIUS.card)
      .when(on, (el) => el.bg(t.raised))
      .cursor_pointer().hover((s) => s.bg(on ? t.raised : t.hover))
      .on_click((_e, cx) => {
        this.section = id;
        this.pageLog(`nav: ${id}`);
        if (id === "driver") this.syncRunner("driver");
        if (id === "roles" && this.doc?.kind === "roles" && this.doc.roleId) this.syncRunner(this.doc.roleId);
        // The three Workspace groups read two different service routes.
        if (id === "machines") this.loadMachines(cx);
        else if ((id === "task" || id === "notify") && !this.workspace) this.loadWorkspace(cx);
        cx.notify();
      })
      .when(Boolean(icon), (el) => el.child(svg(icon).size(14).text_color(on ? t.accent : t.dim)))
      .child(div().flex_1().text_size(TEXT.body).text_color(on ? t.foreground : t.muted).child(copyable(label, { size: TEXT.body, color: on ? t.foreground : t.muted })))
      .when(Boolean(badge), (el) => el.child(div().h(16).px(5).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child(copyable(badge, { size: 10, color: t.dim }))));
  }

  body(t) {
    if (this.section === "roles") return this.definitionPage(t, "roles", this._cx);
    if (this.section === "playbooks") return this.definitionPage(t, "playbooks", this._cx);
    if (this.section === "coordinator") return this.coordinator(t);
    if (this.section === "driver") return this.driver(t);
    if (this.section === "push") return this.pushPage(t);
    if (this.section === "pull") return this.pullPage(t);
    if (this.section === "task") return this.taskSection(t);
    if (this.section === "notify") return this.notifySection(t);
    if (this.section === "machines") return this.machinesSection(t);
    if (this.section === "diagnostics") return this.diagnostics(t);
    return div();
  }

  render(_cx) {
    this._cx = _cx;
    this.syncModelChoices(_cx);
    const t = theme();
    const nav = this.sidebar(t);
    const tabs = h_flex().flex_none().h(42).px(12).gap(4).items_center().border_b_1().border_color(t.border)
      .child(div().px(8).text_size(TEXT.title).font_semibold().text_color(t.foreground).child(copyable("Collie", { size: TEXT.title, color: t.foreground })))
      .child(this.topTab(t, "collaboration", "协作模式"))
      .child(this.topTab(t, "ingress", "Ingress"))
      .child(this.topTab(t, "workspace", "工作区"))
      .child(this.topTab(t, "system", "系统"));
    const content = div().relative().flex_1().min_w(0).h_full()
      .child(div().id("collie-settings-body").size_full().overflow_y_scroll()
        .child(div().px(28).py(22)
          .child(this.body(t))
          .when(this.error, (el) => el.child(div().pt(16).text_size(TEXT.label).text_color(t.ansi1).child(copyable(this.error, { color: t.ansi1 }))))))
      .child(Scrollbar.vertical("collie-settings-body").absolute().inset_0())
      .when(Boolean(this.rotateApp), (el) => el.child(this.rotateDialog(t)));
    const card = v_flex().id("collie-settings").track_focus(this.handle).w_full().h_full().max_h(900).min_h(0)
      .rounded(12).border_1().border_color(t.border).bg(t.popover).shadow_lg().overflow_hidden()
      .on_click((_e, cx) => cx.stop_propagation())
      .on_key_down((e, cx) => { if (e.key === "escape") this.close(); })
      .child(tabs)
      .child(h_flex().flex_1().min_h(0).items_start().child(nav).child(content));
    return div().id("collie-settings-root").relative().size_full().flex().items_center().justify_center()
      .on_click(() => this.close()).child(card)
      .when(this.confirmDelete, (el) => el.child(this.deleteConfirm(t, _cx)));
  }
}
