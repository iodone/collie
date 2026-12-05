import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { appHome, closeOverlay, exec, home, props, readTextFile, spaces, theme, writeTextFile } from "herdr";
import { coordinatorPath, taskSettingsPath } from "./lib/inbox-settings.js";
import { blankPlaybookText, blankRoleText, configDirectory, definitionFile } from "./lib/definition-files.js";
import { TEXT, RADIUS, H, button, segmented, menuRow, dialogFooter, link, toggleSwitch } from "./lib/ui.js";
import { loadChoices } from "./lib/settings.js";
import { isWorktreePath } from "./core/paths.js";
import { choiceFor } from "./lib/model-choice.js";

const sectionIcon = "mods/collie-chrome/network.svg";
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

export default class InboxSettings extends View {
  init(_props, cx) {
    this.tab = "collaboration";
    this.section = "coordinator";
    this.cfg = {};
    this.raw = null;
    this.ingressCfg = {};
    this.ingressRaw = null;
    this.taskCfg = {};
    this.taskRaw = null;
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
    this.sourceInputs = {};
    this.clientInputs = {};
    this.newSource = InputState.new({ placeholder: "source name" });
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
    await this.loadConfigFiles();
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
      this.coordinatorCoord = this.makeCoord("coordinator", this.cfg.everywhere?.coordinator ?? {});
      this.runnerCoords = new Map();
    } catch (error) {
      this.modelError = String(error?.message ?? error);
    }
  }

  saved() { return this.savedAt ? div().text_size(TEXT.label).text_color(theme().dim).child("Saved") : null; }

  queueSave(key, task, cx) {
    const previous = this.saveQueues[key] ?? Promise.resolve();
    const run = previous.catch(() => {}).then(async () => {
      try {
        await task();
        this.savedAt = Date.now();
      } catch (error) { this.error = String(error?.message ?? error); }
    });
    this.saveQueues[key] = run;
    cx.spawn(async (cx) => {
      await run;
      cx.notify();
      cx.timer.after(2200, (cx) => { this.savedAt = 0; cx.notify(); });
    });
  }

  /** The three config files the page shows. It reads them here; only the service writes them. */
  async loadConfigFiles() {
    this.raw = await readTextFile(coordinatorPath(home())).catch(() => null);
    try { this.cfg = JSON.parse(this.raw ?? "{}"); } catch { this.cfg = {}; }

    this.ingressRaw = await readTextFile(`${home()}/.config/collie/sources.json`).catch(() => null);
    try { this.ingressCfg = JSON.parse(this.ingressRaw ?? "{}"); } catch { this.ingressCfg = {}; }
    this.ensureIngressInputs();

    this.taskRaw = await readTextFile(taskSettingsPath(home())).catch(() => null);
    try { this.taskCfg = JSON.parse(this.taskRaw ?? "{}"); } catch { this.taskCfg = {}; }
  }

  /** The service applies a queued write on its next tick; the page re-reads the files then. */
  reloadConfigSoon(cx) {
    for (const ms of [2500, 17000]) {
      cx?.timer?.after(ms, (after) => { this.loadConfigFiles().then(() => after?.notify?.()); });
    }
  }

  /** Queue writes for the service, which is the only writer of settings.json, coordinator.json
   * and sources.json. */
  queueWrites(payloads) {
    // One file, so the read-append-write is serialized: two saves must never lose each other.
    const path = `${home()}/.local/state/collie/settings-write.json`;
    const append = async () => {
      const previous = await readTextFile(path).catch(() => null);
      let queued = [];
      try { queued = JSON.parse(previous || "[]"); } catch { queued = []; }
      if (!Array.isArray(queued)) queued = [queued];
      await writeTextFile(path, JSON.stringify([...queued, ...payloads]));
      this.pageLog(`writes queued: ${payloads.map((item) => `${item.kind}${item.key ? `.${item.key}` : ""}`).join(", ")}`);
    };
    this.configWrites = (this.configWrites ?? Promise.resolve()).then(append, append);
    return this.configWrites;
  }

  saveCoordinator(patch, cx) {
    const payloads = Object.entries(patch).map(([key, value]) => ({
      layer: "everywhere", file: "coordinator", kind: "coordinator", key, value,
    }));
    this.queueSave("coordinator", async () => {
      if (this.taskCfg?.pushed_from) {
        throw new Error("These settings are a copy pushed from the machine whose window sets them: change them there.");
      }
      await this.queueWrites(payloads);
      this.reloadConfigSoon(cx);
    }, cx);
  }

  saveRole(role, patch, cx) {
    const payloads = Object.entries(patch).map(([key, value]) => ({ layer: "everywhere", kind: "role", role, key, value }));
    this.queueSave("tasks", async () => {
      if (this.taskCfg?.pushed_from) {
        throw new Error("These settings are a copy pushed from the machine whose window sets them: change them there.");
      }
      await this.queueWrites(payloads);
      this.reloadConfigSoon(cx);
    }, cx);
  }

  /** The Spaces a person can pick: live folders, never a task's worktree. */
  liveSpaces() {
    return spaces().filter((space) => !isWorktreePath(space.folder));
  }

  /** The Workspace scopes come from the service's snapshot: written at boot, after each write and
   * on every tick. The window cannot run the CLI, so this file is what the page reads. */
  async loadWorkspace(cx) {
    const scope = this.scope;
    const snapshot = await this.readSnapshot();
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
    cx?.notify?.();
  }

  /** One line to ~/.local/state/collie/settings-page.log, written with the file API rather than
   * exec, so a page whose exec never answers can still say how far it got. Writes are queued, so
   * two lines never race each other away. */
  pageLog(line) {
    const path = `${home()}/.local/state/collie/settings-page.log`;
    const text = `${new Date().toISOString()} ${line}\n`;
    this.logQueue = (this.logQueue ?? Promise.resolve())
      .then(() => readTextFile(path).catch(() => ""))
      .then((previous) => writeTextFile(path, `${previous ?? ""}${text}`))
      .catch(() => {});
  }

  /** The service's snapshot of every scope, read with the file API. */
  async readSnapshot() {
    try {
      return JSON.parse((await readTextFile(`${home()}/.local/state/collie/settings-snapshot.json`)) || "{}");
    } catch {
      return null;
    }
  }

  /** The Machines page reads the rows every machine shares and this computer's health. */
  async loadMachines(cx) {
    const snapshot = await this.readSnapshot();
    if (snapshot?.machines) {
      this.machines = snapshot.machines;
      this.machinesError = null;
      this.pageLog("machines: snapshot");
    } else {
      this.machines = null;
      this.machinesError = "The service's settings snapshot is not there: is the Collie service running?";
      this.pageLog(`machines: no view (${this.machinesError})`);
    }
    cx?.notify?.();
  }

  /** One write, left in the service's queue file: it applies on the next tick and refreshes the
   * snapshot, which the page re-reads. The page never writes settings.json itself. */
  async postSetting(payload) {
    await writeTextFile(`${home()}/.local/state/collie/settings-write.json`, JSON.stringify(payload));
    this.pageLog(`write queued: ${payload.kind}.${payload.key}`);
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
    this.queueSave("workspace", async () => {
      await this.postSetting(payload);
      // The service applies the queued write on its next tick and refreshes what the page reads.
      cx?.timer?.after(2500, () => this.loadWorkspace(cx));
      cx?.timer?.after(17000, () => this.loadWorkspace(cx));
    }, cx);
  }

  /** Write one machine row: these are the same for every Space and every machine. */
  writeMachineSetting({ key, value }, cx) {
    const payload = { layer: "everywhere", kind: "machine", key, value };
    this.queueSave("machines", async () => {
      await this.postSetting(payload);
      cx?.timer?.after(2500, () => this.loadMachines(cx));
      cx?.timer?.after(17000, () => this.loadMachines(cx));
    }, cx);
  }

  ensureIngressInputs() {
    const make = (source) => {
      const adapter = InputState.new({ placeholder: source.adapter ?? "gitlab" });
      const space = InputState.new({ placeholder: "space (optional)" });
      const secret = InputState.new({ placeholder: "secret env name" });
      const map = InputState.new({ placeholder: "repo=space, repo=space" });
      adapter.set_value(source.adapter ?? "");
      space.set_value(source.space ?? "");
      secret.set_value(source.secret_env ?? "");
      map.set_value(Object.entries(source.space_map ?? {}).map(([key, value]) => `${key}=${value}`).join(", "));
      return { adapter, space, secret, map };
    };
    for (const [name, source] of Object.entries(this.ingressCfg.sources ?? {})) {
      if (this.sourceInputs[name]) continue;
      const inputs = make(source);
      inputs.adapter.on("blur", (_e, cx) => this.saveSource(name, { adapter: inputs.adapter.content().text.trim() }, cx));
      inputs.space.on("blur", (_e, cx) => this.saveSource(name, { space: inputs.space.content().text.trim() }, cx));
      inputs.secret.on("blur", (_e, cx) => this.saveSource(name, { secret_env: inputs.secret.content().text.trim() }, cx));
      inputs.map.on("blur", (_e, cx) => {
        const space_map = {};
        for (const part of inputs.map.content().text.split(",")) {
          const [key, value] = part.split("=").map((item) => item.trim());
          if (key && value) space_map[key] = value;
        }
        this.saveSource(name, { space_map }, cx);
      });
      this.sourceInputs[name] = inputs;
    }
    for (const [name, client] of Object.entries(this.ingressCfg.clients ?? {})) {
      if (this.clientInputs[name]) continue;
      const token = InputState.new({ placeholder: "token env name" });
      const space = InputState.new({ placeholder: "space" });
      token.set_value(client.token_env ?? "");
      space.set_value(client.space ?? "");
      token.on("blur", (_e, cx) => this.saveClient(name, { token_env: token.content().text.trim() }, cx));
      space.on("blur", (_e, cx) => this.saveClient(name, { space: space.content().text.trim() }, cx));
      this.clientInputs[name] = { token, space };
    }
  }

  saveSource(name, patch, cx) {
    const sources = { ...(this.ingressCfg.sources ?? {}) };
    sources[name] = { ...(sources[name] ?? {}), ...patch };
    this.saveIngress({ sources }, cx);
  }

  saveClient(name, patch, cx) {
    const clients = { ...(this.ingressCfg.clients ?? {}) };
    clients[name] = { ...(clients[name] ?? {}), ...patch };
    this.saveIngress({ clients }, cx);
  }

  addSource(cx) {
    const name = this.newSource.content().text.trim();
    if (!name) return;
    const sources = { ...(this.ingressCfg.sources ?? {}) };
    if (sources[name]) return;
    sources[name] = { adapter: name, enabled: true };
    this.ingressCfg = { ...this.ingressCfg, sources };
    this.ensureIngressInputs();
    this.saveIngress({ sources }, cx);
    this.newSource.set_value("");
  }

  field(t, label, state) {
    return v_flex().gap(3).py(7).child(div().text_size(TEXT.label).text_color(t.dim).child(label))
      .child(div().w(320).child(Input.new(state)));
  }

  sourceCard(t, name, source) {
    const inputs = this.sourceInputs[name];
    return v_flex().w_full().py(10).border_b(1).border_color(t.border)
      .child(h_flex().w_full().items_center().gap(10)
        .child(div().flex_1().text_size(TEXT.body).font_medium().text_color(t.foreground).child(name))
        .child(segmented(`ingress-source-${name}`, [["off", "Off"], ["on", "On"]], source.enabled === false ? "off" : "on",
          (v, _e, cx) => this.setSourceEnabled(name, v === "on", cx))))
      .when(Boolean(inputs), (el) => el
        .child(this.field(t, "Adapter", inputs.adapter))
        .child(this.field(t, "Default space", inputs.space))
        .child(this.field(t, "Secret env", inputs.secret))
        .child(this.field(t, "Space map", inputs.map)));
  }

  clientCard(t, name, client) {
    const inputs = this.clientInputs[name];
    return v_flex().w_full().py(10).border_b(1).border_color(t.border)
      .child(h_flex().w_full().items_center().gap(10)
        .child(div().flex_1().text_size(TEXT.body).font_medium().text_color(t.foreground).child(name))
        .child(segmented(`ingress-client-${name}`, [["off", "Off"], ["on", "On"]], client.enabled === false ? "off" : "on",
          (v, _e, cx) => this.setClientEnabled(name, v === "on", cx))))
      .when(Boolean(inputs), (el) => el
        .child(this.field(t, "Token env", inputs.token))
        .child(this.field(t, "Space", inputs.space)));
  }

  saveIngress(patch, cx) {
    this.queueSave("ingress", async () => {
      await this.queueWrites([{ kind: "ingress", ...patch }]);
      this.reloadConfigSoon(cx);
    }, cx);
  }

  setSourceEnabled(name, enabled, cx) {
    const sources = { ...(this.ingressCfg.sources ?? {}) };
    sources[name] = { ...(sources[name] ?? {}), enabled };
    this.saveIngress({ sources }, cx);
  }

  setClientEnabled(name, enabled, cx) {
    const clients = { ...(this.ingressCfg.clients ?? {}) };
    clients[name] = { ...(clients[name] ?? {}), enabled };
    this.saveIngress({ clients }, cx);
  }

  close() { closeOverlay(props().overlay); }

  row(t, title, about, control, under = null) {
    return v_flex().w_full().gap(10).py(12).border_b(1).border_color(t.border)
      .child(h_flex().w_full().gap(16).items_center()
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(title))
          .child(div().text_size(TEXT.label).line_height("17px").text_color(t.dim).child(about))
          .when(Boolean(under), (el) => el.child(under)))
        .child(div().flex_none().child(control)));
  }

  heading(t, title, about = null) {
    return v_flex().pb(8).gap(4)
      .child(div().text_size(TEXT.title).font_semibold().text_color(t.foreground).child(title))
      .when(Boolean(about), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child(about)));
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
      .child(div().w(8).flex_none().text_size(TEXT.label).text_color(t.dim).child("•"))
      .child(div().flex_1().text_size(TEXT.label).line_height("17px").text_color(t.muted).child(item))));
    return v_flex().pb(12).gap(6)
      .child(div().text_size(TEXT.label).line_height("17px").text_color(t.muted).child(text.purpose))
      .child(v_flex().gap(3).child(div().text_size(TEXT.label).font_medium().text_color(t.foreground).child("它负责"))
        .child(list(text.duties)))
      .child(v_flex().gap(3).child(div().text_size(TEXT.label).font_medium().text_color(t.foreground).child("它不负责"))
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
    return this.taskCfg?.everywhere?.roles?.[role] ?? {};
  }

  modelControl(t, role, coord) {
    if (this.modelError) return div().text_size(TEXT.label).text_color(t.ansi1).child(this.modelError);
    if (!coord) return div().text_size(TEXT.label).text_color(t.dim).child("Loading agents…");
    const agent = coord.sel.agent;
    const menu = coord.data.menus[agent] ?? { models: [] };
    const current = coord.sel.model && menu.models.find((item) => item.id === coord.sel.model);
    const open = this.modelMenu === role;
    return v_flex().gap(6)
      .child(h_flex().id(`model-${role}`).h(H.sm).px(8).gap(6).items_center().rounded(RADIUS.control)
        .border_1().border_color(t.input).bg(t.background).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((e, cx) => {
          cx.stop_propagation();
          this.modelMenu = open ? null : role;
          cx.notify();
        })
        .child(div().min_w(110).max_w(220).truncate().text_size(TEXT.label).text_color(current ? t.foreground : t.dim)
          .child(current?.name ?? coord.sel.model ?? "CLI default"))
        .child(svg("mods/collie-chrome/chevron-down.svg").size(12).text_color(t.dim)))
      .when(open, (el) => el.child(v_flex().w_full().p(4).rounded(RADIUS.card)
        .border_1().border_color(t.border).bg(t.popover)
        .when(!menu.models.length, (x) => x.child(div().px(8).py(6).text_size(TEXT.label).text_color(t.dim).child("No models.")))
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
    const current = this.cfg.everywhere?.coordinator ?? {};
    const coord = this.coordinatorCoord;
    return v_flex()
      .child(this.heading(t, "Coordinator", "系统固定，不能改；这里只调整它怎么运行。"))
      .child(this.roleSummary(t, "coordinator"))
      .child(this.row(t, "工具", "运行 Coordinator 时使用的工具。",
        segmented("coordinator-agent", AGENTS, current.cli ?? "claude", (cli, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, agent: cli };
          this.modelMenu = null;
          this.saveCoordinator({ cli }, cx);
        })))
      .child(this.row(t, "模型", "使用工具默认模型，或指定一个模型。",
        this.modelControl(t, "coordinator", coord), this.saved()))
      .child(this.row(t, "思考强度", "每次判断时投入多少思考。",
        segmented("coordinator-effort", EFFORTS, current.effort ?? "high", (effort, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, effort };
          this.saveCoordinator({ effort }, cx);
        }, { size: "lg" })))
      .child(this.row(t, "权限", "Coordinator 默认可以做什么。",
        segmented("coordinator-perm", [["auto", "Auto"], ["manual", "Ask"], ["acceptEdits", "Accept edits"]], current.perm ?? "auto",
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
        segmented(`${role}-agent`, AGENTS, current.agent ?? "claude", (agent, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, agent };
          this.modelMenu = null;
          this.saveRole(role, { agent }, cx);
        })))
      .child(this.row(t, "模型", "使用工具默认模型，或指定一个模型。",
        this.modelControl(t, role, coord), this.saved()))
      .child(this.row(t, "思考强度", "执行这个角色时投入多少思考。",
        segmented(`${role}-effort`, EFFORTS, current.effort ?? "high", (effort, _e, cx) => {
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
      .child(h_flex().w_full().gap(8).py(10).items_center()
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child("Applies to"))
        .child(this.scopeMenu(t, list, picked))
        .when(remote, (el) => el.child(div().flex_none().px(6).py(2).rounded(5).bg(t.raised)
          .text_size(TEXT.id).text_color(t.dim).child(`${machine} · read-only`))))
      .child(v_flex().pb(10).gap(3).border_b(1).border_color(t.border)
        .child(div().text_size(TEXT.label).line_height("17px").text_color(t.dim).child(picked
          ? "Only this space, on This computer. What it doesn't set is inherited from Everywhere."
          : "Every space, unless it sets its own."))
        .when(Boolean(picked?.folder), (el) => el.child(div().font_family("JetBrains Mono").text_size(TEXT.id)
          .text_color(t.dim).truncate().child(picked.folder))));
  }

  /** The "Applies to" dropdown: Everywhere, then every live Space with its machine as a hint. */
  scopeMenu(t, list, picked) {
    const open = this.scopeMenuOpen;
    const pick = (scope, cx) => { this.scope = scope; this.scopeMenuOpen = false; this.loadWorkspace(cx); cx.notify(); };
    return v_flex().relative()
      .child(h_flex().id("workspace-scope-pick").h(H.sm).px(8).gap(6).items_center().rounded(RADIUS.control)
        .border_1().border_color(t.input).bg(t.background).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.scopeMenuOpen = !open; cx.notify(); })
        .child(div().min_w(140).max_w(260).truncate().text_size(TEXT.label).text_color(t.foreground)
          .child(picked ? picked.name ?? picked.id : "Everywhere"))
        .child(svg("mods/collie-chrome/chevron-down.svg").size(12).text_color(t.dim)))
      .when(open, (el) => el.child(v_flex().w_full().p(4).rounded(RADIUS.card).border_1().border_color(t.border).bg(t.popover)
        .child(menuRow("workspace-scope-everywhere", "Everywhere", {
          check: !picked,
          onClick: (_e, cx) => pick(null, cx),
        }))
        .children(list.map((space) => menuRow(`workspace-scope-${space.id}`, space.name ?? space.id, {
          hint: space.machine ?? null,
          check: space.id === picked?.id,
          onClick: (_e, cx) => pick(space.id, cx),
        })))));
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
          .child(String(resolved?.value ?? "") || "—")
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
    if (!this.workspace) return div().py(12).text_size(TEXT.label).text_color(t.dim).child("Loading settings…");
    return this.workspace;
  }

  /** Under a row: the layer that holds the value, or where it is inherited from. */
  provenance(t, { id, resolved, setWord, remote, onReset }) {
    const own = Boolean(resolved?.own);
    const source = SOURCE_WORD[resolved?.source ?? "default"] ?? "Everywhere";
    if (!own) return div().text_size(TEXT.label).text_color(t.dim).child(`Inherited from ${source}`);
    if (remote) return div().text_size(TEXT.label).text_color(t.dim).child(setWord);
    return h_flex().gap(4).items_center().text_size(TEXT.label).text_color(t.dim)
      .child(`${setWord} ·`)
      .child(link(`${id}-reset`, "Reset", (_e, cx) => onReset(cx)));
  }

  /** A stepper: −, the value in force, +. One step at a time, never outside its range. */
  stepper(t, { id, value, min = 1, max = null, step = 1, show = String, remote = false, onChange }) {
    const current = Number.isFinite(Number(value)) ? Number(value) : min;
    const clamp = (next) => Math.min(max ?? Infinity, Math.max(min, next));
    return h_flex().h(H.sm).gap(4).items_center()
      .child(button(`${id}-dec`, "−", { kind: "secondary", disabled: remote || current <= min,
        onClick: (_e, cx) => onChange(clamp(current - step), cx) }))
      .child(div().min_w(40).flex().justify_center().text_size(TEXT.body).text_color(t.foreground).child(show(current)))
      .child(button(`${id}-inc`, "+", { kind: "secondary", disabled: remote || current >= (max ?? Infinity),
        onClick: (_e, cx) => onChange(clamp(current + step), cx) }));
  }

  /** The Machines page: these rows are the same for every Space and every machine, so there is
   * nothing to pick. */
  machinesSection(t) {
    this.pageLog(`machines render: data=${Boolean(this.machines)} error=${this.machinesError ?? ""}`);
    try {
      return this.machinesBody(t);
    } catch (error) {
      // A page that cannot be drawn says so here instead of leaving the window blank, and leaves
      // the reason in the log.
      const message = String(error?.message ?? error);
      this.pageLog(`machines render failed: ${message}`);
      return v_flex().py(12).gap(6)
        .child(div().text_size(TEXT.body).text_color(t.ansi1).child("The Machines page could not be drawn."))
        .child(div().text_size(TEXT.label).text_color(t.dim).child(message));
    }
  }

  machinesBody(t) {
    const remote = Boolean(this.machines?.pushed_from);
    return v_flex()
      .child(div().pt(4).pb(10).text_size(TEXT.label).line_height("17px").text_color(t.dim).child("The same for every space."))
      .child(this.heading(t, "Machines"))
      .child(div().pb(8).text_size(TEXT.label).line_height("17px").text_color(t.dim).child("When new tasks wait, on every machine"))
      .when(remote, (el) => el.child(div().pb(8).text_size(TEXT.label).line_height("17px").text_color(t.dim)
        .child(`${this.machines.pushed_from} holds this machine's settings file: change them where that machine's window is.`)))
      .child(this.machineBody(t, remote));
  }

  /** The five machine rows, then what this computer reports about itself. */
  machineBody(t, remote) {
    if (this.machinesError) {
      return div().py(12).text_size(TEXT.label).text_color(t.ansi1).child(this.machinesError);
    }
    const view = this.machines;
    if (!view) return div().py(12).text_size(TEXT.label).text_color(t.dim).child("Loading settings…");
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
        .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child("Health"))
        .child(div().text_size(TEXT.label).text_color(t.dim).child("Read just now")));
    if (!health) {
      return v_flex().child(head)
        .child(div().pb(10).text_size(TEXT.label).text_color(t.dim).child("Health unavailable"));
    }
    const gb = (bytes) => (Number(bytes) / 1024 ** 3).toFixed(1);
    const disks = Array.isArray(health.disks) ? health.disks : [];
    const disk = disks.find((item) => item.path === "home") ?? disks[0] ?? null;
    const meter = (label, pct, detail) => v_flex().w_full().gap(6).py(10).border_b(1).border_color(t.border)
      .child(h_flex().w_full().items_center().gap(16)
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child(label))
        .child(div().flex_1().h(6).rounded(3).bg(t.raised)
          .child(div().h_full().rounded(3).bg(t.accent).w(`${Math.min(100, Math.max(0, Number(pct) || 0))}%`)))
        .child(div().w(56).flex_none().text_right().text_size(TEXT.body).text_color(t.foreground).child(`${pct}%`)))
      .child(div().pl(136).text_size(TEXT.label).text_color(t.dim).child(detail));
    return v_flex().child(head)
      .child(meter("CPU", health.cpu, `Load ${health.load} on ${health.cores} cores`))
      .child(meter("Memory", health.memory, `${gb(health.mem_used)} of ${gb(health.mem_total)} GB`))
      .child(meter("Disk", health.disk, disk ? `home ${disk.pct}% · ${disk.free_gb} GB free` : "—"));
  }

  diagnostics(t) {
    return v_flex()
      .child(this.heading(t, "Diagnostics", "Paths and service state; runtime data is not editable here."))
      .child(this.row(t, "Config directory", "Coordinator, roles, ingress and workspace configuration.",
        div().text_size(TEXT.label).text_color(t.dim).child("~/.config/collie")))
      .child(this.row(t, "State directory", "Ledger, queue, ingress snapshot, pending notifications and sockets.",
        div().text_size(TEXT.label).text_color(t.dim).child("~/.local/state/collie")))
      .child(this.row(t, "Event ingress", "Native POST /v1/ingress and vendor POST /v1/in/<source>.",
        div().text_size(TEXT.label).text_color(t.dim).child("service.sock")));
  }

  ingress(t) {
    const sources = Object.entries(this.ingressCfg.sources ?? {});
    const clients = Object.entries(this.ingressCfg.clients ?? {});
    return v_flex()
      .child(this.heading(t, "Ingress", "Native Collie Event clients and vendor webhook adapters."))
      .child(this.row(t, "Native clients", "Clients that already speak the Collie Event contract; use /v1/ingress.",
        div().text_size(TEXT.label).text_color(t.dim).child("Unix socket / TCP")))
      .when(Boolean(clients.length), (el) => el.child(v_flex().py(4).children(clients.map(([name, client]) => this.clientCard(t, name, client)))))
      .child(this.row(t, "Vendor sources", "Webhook adapters for GitLab/GitHub-style payloads; use /v1/in/<source>.",
        div().text_size(TEXT.label).text_color(t.dim).child("Adapter + space map")))
      .when(Boolean(sources.length), (el) => el.child(v_flex().py(4).children(sources.map(([name, source]) => this.sourceCard(t, name, source)))))
      .child(h_flex().pt(12).gap(8).items_center()
        .child(div().w(180).child(Input.new(this.newSource)))
        .child(button("ingress-add-source", "Add source", { kind: "secondary", onClick: (_e, cx) => this.addSource(cx) })));
  }

  topTab(t, id, label) {
    const on = this.tab === id;
    return div().id(`collie-settings-tab-${id}`).h(30).px(12).flex().items_center().rounded(RADIUS.card)
      .when(on, (el) => el.bg(t.raised))
      .cursor_pointer().hover((s) => s.bg(on ? t.raised : t.hover))
      .on_click((_e, cx) => {
        this.tab = id;
        this.section = id === "collaboration" ? "coordinator" : id === "connections" ? "ingress" : id === "workspace" ? "task" : "diagnostics";
        if (id === "workspace") this.loadWorkspace(cx);
        cx.notify();
      })
      .child(div().text_size(TEXT.body).text_color(on ? t.foreground : t.muted).child(label));
  }

  sidebar(t) {
    const item = (id, label, badge = null) => this.navItem(t, id, label, null, badge);
    if (this.tab === "connections") return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border).children([item("ingress", "Ingress")]);
    if (this.tab === "workspace") return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border)
      .children([item("task", "Task"), item("notify", "Notify"), item("machines", "Machines")]);
    if (this.tab === "system") return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border).children([item("diagnostics", "Diagnostics")]);
    return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border)
      .child(div().px(8).pt(6).pb(4).text_size(TEXT.label).font_medium().text_color(t.dim).child("System"))
      .child(item("coordinator", "Coordinator"))
      .child(item("driver", "Driver"))
      .child(div().h(1).mx(8).my(6).bg(t.border))
      .child(div().px(8).pt(2).pb(4).text_size(TEXT.label).font_medium().text_color(t.dim).child("User"))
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
  createNewDefinition(kind, cx) {
    cx.spawn(async (cx) => {
      try {
        const dir = configDirectory(home(), kind);
        const base = kind === "roles" ? "role" : "playbook";
        const taken = new Set((kind === "roles" ? this.roles : this.playbooks).map((item) => item.name));
        let n = 1, id = `${base}-${n}`, path = definitionFile(home(), kind, id);
        while (taken.has(id) || await readTextFile(path) !== null) {
          n += 1;
          id = `${base}-${n}`;
          path = definitionFile(home(), kind, id);
        }
        await exec("mkdir", ["-p", dir]);
        await writeTextFile(path, kind === "roles" ? blankRoleText(id) : blankPlaybookText(id), null);
        const reloaded = await exec(`${appHome()}/bin/collie`, ["roles", "reload"]);
        if (reloaded.code !== 0) throw new Error((reloaded.stderr || reloaded.stdout || "reload failed").trim());
        await this.load();
        this.viewTab = kind === "roles" ? "runner" : "prompt";
        this.confirmDelete = false;
        this.openDefinition(kind, path, cx);
        this.savedAt = Date.now();
        cx.timer.after(2200, (cx) => { this.savedAt = 0; cx.notify(); });
      } catch (error) { this.definitionError = String(error?.message ?? error); }
      cx.notify();
    });
  }

  editorTab(t, id, label, on, cx) {
    return h_flex().id(`definition-tab-${id}`).h(30).px(12).gap(6).items_center().rounded(RADIUS.card).cursor_pointer()
      .text_size(TEXT.body).when(on, (el) => el.bg(t.raised).text_color(t.foreground).font_medium())
      .when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((e, c) => { c.stop_propagation(); this.viewTab = id; c.notify(); })
      .child(label);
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
    cx.spawn(async (cx) => {
      try {
        const removed = await exec("rm", [doc.file]);
        if (removed.code !== 0) throw new Error((removed.stderr || removed.stdout || "delete failed").trim());
        this.doc = null;
        delete this.picks[doc.kind];
        this.fileEditor.set_value("");
        this.fileNameInput.set_value("");
        const reloaded = await exec(`${appHome()}/bin/collie`, ["roles", "reload"]);
        if (reloaded.code !== 0) throw new Error((reloaded.stderr || reloaded.stdout || "reload failed").trim());
        await this.load();
        this.definitionError = null;
        this.savedAt = Date.now();
        cx.timer.after(2200, (cx) => { this.savedAt = 0; cx.notify(); });
      } catch (error) { this.definitionError = String(error?.message ?? error); }
      cx.notify();
    });
  }

  deleteConfirm(t, cx) {
    const doc = this.doc;
    if (!doc) return div();
    const noun = doc.kind === "roles" ? "role" : "playbook";
    return div().absolute().inset_0().flex().items_center().justify_center().bg(t.background)
      .on_click((_e, c) => { c.stop_propagation(); this.confirmDelete = false; c.notify(); })
      .child(v_flex().id("delete-confirm").w(440).rounded(12).border_1().border_color(t.border).bg(t.popover).p(18).gap(8)
        .on_click((_e, c) => c.stop_propagation())
        .child(div().text_size(TEXT.title).font_semibold().text_color(t.foreground).child(`Delete ${noun}?`))
        .child(div().text_size(TEXT.label).line_height("18px").text_color(t.muted)
          .child(`This removes ${this.fileName(doc.file)} from ~/.config/collie/${doc.kind}. It cannot be undone.`))
        .child(div().h(8))
        .child(dialogFooter({
          onCancel: (_e, cx) => { this.confirmDelete = false; cx.notify(); },
          primary: { id: "delete-confirm-yes", label: `Delete ${noun}`, onClick: (_e, cx) => this.deleteDefinition(cx) },
        })));
  }

  definitionEditor(t, kind, cx) {
    const doc = this.doc;
    if (!doc || doc.kind !== kind) return v_flex().pt(14).text_size(TEXT.label).text_color(t.dim)
      .child(`选择一个 ${kind === "roles" ? "role" : "playbook"}，或新建一个。`);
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
        .child(div().w_full().rounded(RADIUS.card).border_1().border_color(t.input).bg(t.background).p(8)
          .child(Textarea.new(this.fileEditor).w_full().h(440).text_size(TEXT.body)))))
      .when(this.definitionError, (el) => el.child(div().pt(2).text_size(TEXT.label).text_color(t.ansi1).child(this.definitionError)));
  }

  saveDefinition(cx) {
    const doc = this.doc;
    if (!doc) return;
    const text = this.fileEditor.value();
    let name = this.fileNameInput.content().text.trim();
    if (name && !name.endsWith(".md")) name += ".md";
    cx.spawn(async (cx) => {
      try {
        if (!text.trim()) throw new Error("文件不能为空");
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(name) || name.includes("..")) {
          throw new Error("文件名只能包含字母、数字、点、-、_，并以 .md 结尾");
        }
        const dir = doc.file.slice(0, doc.file.lastIndexOf("/"));
        let file = doc.file;
        const next = `${dir}/${name}`;
        if (next !== file) {
          if (await readTextFile(next) !== null) throw new Error(`${name} already exists`);
          await exec("mv", [file, next]);
          file = next;
          // The move happened; keep the editor pointed at it even if the following write fails.
          this.doc = { ...this.doc, file };
          this.picks[doc.kind] = file;
        }
        await writeTextFile(file, text, doc.original);
        this.doc = { ...this.doc, file, original: text };
        this.fileNameInput.set_value(name);
        const reloaded = await exec(`${appHome()}/bin/collie`, ["roles", "reload"]);
        if (reloaded.code !== 0) throw new Error((reloaded.stderr || reloaded.stdout || "reload failed").trim());
        await this.load();
        const role = doc.kind === "roles" ? this.roles.find((item) => item.file === file) : null;
        this.doc = { ...this.doc, roleId: role?.name ?? null };
        if (role) this.syncRunner(role.name);
        this.definitionError = null;
        this.savedAt = Date.now();
        cx.timer.after(2200, (cx) => { this.savedAt = 0; cx.notify(); });
      } catch (error) { this.definitionError = String(error?.message ?? error); }
      cx.notify();
    });
  }

  filePicker(t, kind, files, cx) {
    const key = kind;
    const picked = this.picks[key];
    const title = kind === "roles" ? "Roles" : "Playbooks";
    const open = this.menu === key;
    return v_flex().gap(6).py(10).border_b(1).border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child(title))
        .child(div().flex_1().min_w(0).text_size(TEXT.label).text_color(t.dim).child(this.definitionDirectory(kind)))
        .child(h_flex().id(`pick-${key}`).h(H.sm).px(8).gap(6).items_center().rounded(RADIUS.control).border_1().border_color(t.input).bg(t.background).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, c) => { c.stop_propagation(); this.menu = open ? null : key; c.notify(); })
          .child(div().min_w(110).max_w(220).truncate().text_size(TEXT.label).text_color(picked ? t.foreground : t.dim).child(picked ? this.fileName(picked) : "Select file"))
          .child(svg("mods/collie-chrome/chevron-down.svg").size(12).text_color(t.dim)))
        .child(button(`new-${key}`, "New", { kind: "secondary", onClick: (_e, c) => this.createNewDefinition(kind, c) })))
      .when(open, (el) => el.child(v_flex().w_full().p(4).rounded(RADIUS.card).border_1().border_color(t.border).bg(t.popover)
        .when(!files.length, (x) => x.child(div().px(8).py(6).text_size(TEXT.label).text_color(t.dim).child("没有可显示的文件。")))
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
      .child(div().flex_1().text_size(TEXT.body).text_color(on ? t.foreground : t.muted).child(label))
      .when(Boolean(badge), (el) => el.child(div().h(16).px(5).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child(badge)));
  }

  body(t) {
    if (this.section === "roles") return this.definitionPage(t, "roles", this._cx);
    if (this.section === "playbooks") return this.definitionPage(t, "playbooks", this._cx);
    if (this.section === "coordinator") return this.coordinator(t);
    if (this.section === "driver") return this.driver(t);
    if (this.section === "ingress") return this.ingress(t);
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
      .child(div().px(8).text_size(TEXT.title).font_semibold().text_color(t.foreground).child("Collie"))
      .child(this.topTab(t, "collaboration", "协作模式"))
      .child(this.topTab(t, "connections", "连接"))
      .child(this.topTab(t, "workspace", "工作区"))
      .child(this.topTab(t, "system", "系统"));
    const content = div().relative().flex_1().min_w(0).h_full()
      .child(div().id("collie-settings-body").size_full().overflow_y_scroll()
        .child(div().px(28).py(22)
          .child(this.body(t))
          .when(this.error, (el) => el.child(div().pt(16).text_size(TEXT.label).text_color(t.ansi1).child(this.error)))))
      .child(Scrollbar.vertical("collie-settings-body").absolute().inset_0());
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
