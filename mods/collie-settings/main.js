import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input, TextareaState, Textarea, Editor, EditorState } from "gpui-base";
import { appHome, closeOverlay, exec, home, props, readTextFile, spaces, theme, writeTextFile } from "herdr";
import { client } from "./lib/collie-client.js";

// One door to the service: the client. A mod runs in a sandbox with no network of its own, so the
// client goes out through Herdr's bridge — `exec` of the installed `collie` — and says what a
// failure was: refused, unreachable, malformed or timed out.
let api = null;
const apiClient = () => (api ??= client({ exec, bin: `${appHome()}/bin/collie` }));
import { blankPlaybookText, blankRoleText, definitionFile } from "./lib/definition-files.js";
import { TEXT, RADIUS, H, button, copyable, copyButton, field, iconButton, menuRow, dialogFooter, link, pageHeading, sectionLabel, segmented, settingRow, toggleSwitch } from "./lib/ui.js";
import { loadChoices } from "./lib/settings.js";
import { roleSummary, modelControl, assistant, runnerRows, driver } from "./pages/collaboration.js";
import { taskSection, notifySection, scopeHeader, spaceControl, spaceList, scopeMenu, taskBody, notifyBody, workspaceBody, provenance, stepper, machinesSection, machinesBody, machineBody, machineControl, healthBlock, incomingSection, incomingBody } from "./pages/workspace.js";
import {appRow, spaceOfRepo, routedRepos, unmappedRepos, connectionGuide, spaceHint, connectionCard, exampleBox, scopeGroup, exampleSection, examples, pullExamples, pullPage, pushPage } from "./pages/ingress.js";
import { definitionFiles, definitionDirectory, editorTab, deleteConfirm, definitionEditor, filePicker, definitionPage } from "./pages/definitions.js";
import { sectionIcon, EFFORTS, AGENTS, TASK_ROWS, NOTIFY_ROWS, MACHINE_ROWS, SOURCE_WORD } from "./pages/data.js";
import { isWorktreePath } from "./core/paths.js";
import { choiceFor } from "./lib/model-choice.js";

// The one place the page names the service's settings channel.
// The Task settings group: exactly these four keys, in this order. kind is "number" (a stepper),
// "text" (one line) or "multiline".
// The Notify settings group: what a Space's Assistant pushes, and whether this device shows it.
// kind is "level" (a segmented control) or "toggle".
// The Machines group: the rows the vendored adapter reads on every machine. A Space is not a
// layer here. kind "percent" (a share, shown with %), "load" (a share of the cores, shown as a
// percentage and written back as a share), "toggle" and "gb" (0 is Off).
// Where a value in force comes from, in the person's words.

/** Text a person can select and copy. Every label on these pages goes through it. */

import { guardView } from "./lib/log.js";

class InboxSettings extends View {
  init(_props, cx) {
    this.appKeys = {};
    this.rotateApp = null;
    this.tab = "collaboration";
    this.section = "assistant";
    // What the service's snapshot says about the Collaboration and Ingress tabs.
    this.assistantRunner = { value: {}, source: "default", own: false };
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
    this.assistantCoord = null;
    this.runnerCoords = new Map();
    this.modelSigs = new Map();
    this.policyMax = null;
    this.connectionInputs = {};
    this.sourceInputs = {};
    this.sourceDirty = new Set();
    this.newConnection = InputState.new({ placeholder: "connection name" });
    this.newSource = InputState.new({ placeholder: "source name" });
    this.pollEvery = InputState.new({ placeholder: "60s" });
    this.polling = null;
    this.dirty = new Set();
    const saveEvery = (cx) => {
      const value = this.pollEvery.content().text.trim();
      if (value) this.saveIngress({ every: value }, cx);
    };
    this.pollEvery.on("change", (_e, cx) => { this.dirty.add("every"); cx.notify(); });
    this.pollEvery.on("blur", (_e, cx) => saveEvery(cx));
    this.pollEvery.on("submit", (_e, cx) => saveEvery(cx));
    this.pullProvider = "gitlab";
    this.repoSpaceOpen = null;
    this.sourceError = null;
    this.sourceErrors = {};
    this.tokenError = null;
    this.newApp = InputState.new({ placeholder: "app name" });
    // Keys this page minted, kept only here so a new app can be copied until the page reloads.
    this.copied = null;
    // Push filters by Space too, and both pages end in a code box holding the real request.
    this.pushSpace = null;
    this.appSpaceOpen = false;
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
    // The Incoming page's one field, built here for the same reason: a state created while
    // rendering is refused.
    this.policyField = this.makePolicyInput();
    this.policyShown = "";
    this.policyScope = null;
    this.policyState = null;
    this.policyToken = 0;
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
      const catalog = await apiClient().get("/v1/collaboration").catch(() => ({}));
      this.roles = Array.isArray(catalog.roles) ? catalog.roles : [];
      this.playbooks = Array.isArray(catalog.playbooks) ? catalog.playbooks : [];
    } catch {
      this.roles = [
        { name: "assistant", description: "判断、选择 playbook、分发 Task", origin: "system" },
        { name: "driver", description: "按 playbook 编排 task", origin: "system" },
      ];
    }
    try {
      this.modelData = await loadChoices();
      this.modelError = null;
      this.assistantCoord = this.makeCoord("assistant", this.assistantRunner.value ?? {});
      this.runnerCoords = new Map();
    } catch (error) {
      this.modelError = String(error?.message ?? error);
    }
  }

  saved() { return this.savedAt ? div().text_size(TEXT.label).text_color(theme().dim).child(copyable("Saved", { size: TEXT.label })) : null; }

  /** Every write is a post to the service's API; the page re-reads when it has answered.
   *  `onError` gives a refused write to the row it came from instead of the page-level error. */
  write(payloads, cx, onError) {
    cx.spawn(async (cx) => {
      try {
        for (const payload of Array.isArray(payloads) ? payloads : [payloads]) {
          await this.post("/settings/workspace/write", payload);
        }
        await this.readSnapshotState(cx);
        if (onError) onError(null);
      } catch (error) {
        if (onError) onError(String(error?.message ?? error));
        else this.error = String(error?.message ?? error);
        // An optimistic local change (Pause, a new row) must not outlive a refused write.
        try { await this.readSnapshotState(cx); } catch { /* keep the error */ }
      }
      cx.notify();
    });
  }

  /** One read of the service's snapshot fills every page: the Workspace scopes, the machines, and
   * what the Collaboration and Ingress tabs show. The page reads no configuration file itself. */
  async readSnapshotState(cx) {
    const snapshot = await this.readSnapshot();
    const collaboration = snapshot?.collaboration ?? {};
    this.pushedFrom = collaboration.pushed_from ?? null;
    this.assistantRunner = collaboration.assistant ?? { value: {}, source: "default", own: false };
    this.roleRunners = collaboration.roles ?? {};
    this.ingressState = snapshot?.ingress ?? { connections: {}, sources: {}, clients: {}, poll: {} };
    // The service's own cap on standing instructions; null until a snapshot says what it is.
    this.policyMax = snapshot?.policy?.max ?? null;
    this.ensureIngressInputs();
    this.applyWorkspace(snapshot);
    this.applyMachines(snapshot);
    cx?.notify?.();
  }



  /** Queue writes for the service, which is the only writer of settings.json, assistant.json
   * and sources.json. */
  /** One file per request: nothing the page wrote can be overwritten under it, and the service
   * takes each file away once it has applied it. Returns the path to wait on. */
  /** The service's API is the only writer of settings, sources and the vault. */
  async post(route, payload) {
    return await apiClient().post(route, payload);
  }



  /** The one write path: queue the payloads, then re-read once the service has taken them. */


  saveAssistant(patch, cx) {
    if (this.pushedFrom) { this.error = "These settings are a copy pushed from the machine whose window sets them: change them there."; cx.notify(); return; }
    const payloads = Object.entries(patch).map(([key, value]) => ({
      layer: "everywhere", file: "assistant", kind: "assistant", key, value,
    }));
    this.write(payloads, cx);
  }

  saveRole(role, patch, cx) {
    if (this.pushedFrom) { this.error = "These settings are a copy pushed from the machine whose window sets them: change them there."; cx.notify(); return; }
    const payloads = Object.entries(patch).map(([key, value]) => ({ layer: "everywhere", kind: "role", role, key, value }));
    this.write(payloads, cx);
  }

  /** The Spaces a person can pick: live folders, never a task's worktree. */
  liveSpaces() {
    return spaces().filter((space) => !isWorktreePath(space.folder));
  }

  /** The Workspace scopes come from the service's snapshot: written at boot, after each write and
   * on every tick. The window cannot run the CLI, so this file is what the page reads. */
  loadWorkspace(cx) {
    // A scope change puts the new scope's value in the field at once; a plain refresh leaves an
    // edit in flight alone.
    return this.readSnapshotState(cx).then(() => { this.syncPolicyField(this.policyScope !== this.scope); });
  }

  applyWorkspace(snapshot) {
    const scope = this.scope;
    const view = scope ? snapshot?.workspace?.[scope] : snapshot?.workspace?.everywhere;
    if (view) {
      this.workspace = view;
      this.workspaceError = null;
      this.syncTaskInputs();
    } else {
      this.workspace = null;
      this.workspaceError = snapshot
        ? "The service has no settings for this scope yet; it refreshes them on its next tick."
        : "The service's settings snapshot is not there: is the Collie service running?";
    }
  }

  /** The service's snapshot of every scope, read with the file API. */
  async readSnapshot() {
    try {
      return await apiClient().get("/settings/snapshot");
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
    } else {
      this.machines = null;
      this.machinesError = "The service's settings snapshot is not there: is the Collie service running?";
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
    this.syncPolicyField();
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

  /** The standing instructions field. Everywhere's editor holds the default in force; a Space's
   * holds only that Space's own words. Editing marks it Unsaved and writes two seconds after the
   * last keystroke; leaving the field writes at once. */
  makePolicyInput() {
    const state = TextareaState.new({ placeholder: "", rows: 6 });
    state.set_value("");
    state.on("change", (_e, cx) => {
      const text = state.content().text;
      // Back to what is in force: nothing to write, and no timer still pending.
      if (text === this.policyShown) { this.policyState = null; this.policyToken += 1; cx.notify(); return; }
      if (this.policyMax !== null && text.length > this.policyMax) {
        this.policyState = `Too long: ${text.length} / ${this.policyMax}`;
        this.policyToken += 1;
        cx.notify();
        return;
      }
      this.policyState = "Unsaved";
      this.schedulePolicySave(cx);
      cx.notify();
    });
    state.on("blur", (_e, cx) => this.flushPolicySave(cx));
    return state;
  }

  /** Everywhere's editor holds the default in force; a Space's holds only that Space's own words,
   *  so a Space nobody has written for starts empty instead of carrying a copy of the default. An
   *  edit in flight owns the field; a scope change puts the new scope's value there at once. */
  syncPolicyField(force = false) {
    if (!force && this.policyState === "Unsaved") return;
    const policy = this.workspace?.policy ?? {};
    const text = String(this.scope ? policy.own_text ?? "" : policy.value ?? "");
    this.policyShown = text;
    this.policyScope = this.scope;
    this.policyField?.set_value(text);
  }

  policyInput() {
    return this.policyField;
  }

  policyText() {
    return this.policyField?.content().text ?? "";
  }

  /** What the editor's corner says: nothing, Unsaved, Saved, or why it was refused. */
  policyStatus() {
    return this.policyState;
  }

  /** Two seconds after the last keystroke: whatever is pending is written then. A newer keystroke
   * makes this timer stale, so only the last one writes. */
  schedulePolicySave(cx) {
    const token = (this.policyToken += 1);
    cx.timer.after(2000, (cx) => { if (token === this.policyToken) this.flushPolicySave(cx); });
  }

  /** Stopped editing, or left the field, the page or the scope: write what is pending now, at the
   * scope it was typed in. */
  flushPolicySave(cx) {
    this.policyToken += 1;
    const text = this.policyText();
    if (text === this.policyShown) { this.policyState = null; cx.notify(); return; }
    if (this.policyMax !== null && text.length > this.policyMax) { this.policyState = `Too long: ${text.length} / ${this.policyMax}`; cx.notify(); return; }
    this.savePolicy(text, cx);
  }

  /** Everywhere's Reset: put Collie's own policy back, whatever was typed there. */
  resetPolicy(cx) {
    this.savePolicy(String(this.workspace?.policy?.preset ?? ""), cx);
  }

  /** Write the standing instructions at the picked layer, and say whether the write stuck. */
  savePolicy(text, cx) {
    const space = this.liveSpaces().find((item) => item.id === this.scope) ?? null;
    const payload = {
      layer: space ? "space" : "everywhere",
      ...(space ? { space: space.id } : {}),
      ...(space?.machine ? { machine: space.machine } : {}),
      kind: "policy", key: "policy", value: text.trim() === "" ? null : text,
    };
    const token = this.policyToken;
    this.policyState = "Unsaved";
    cx.spawn(async (cx) => {
      try {
        await this.post("/settings/workspace/write", payload);
        // A newer keystroke is pending: it keeps the field, and its own timer writes it.
        if (token === this.policyToken) this.policyState = "Saved";
        // Read either way: the field must never keep another scope's text.
        await this.readSnapshotState(cx);
      } catch (error) {
        this.policyState = String(error?.message ?? error);
      }
      cx.notify();
    });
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
    this.write([payload], cx);
  }

  /** Write one machine row: these are the same for every Space and every machine. */
  writeMachineSetting({ key, value }, cx) {
    this.write([{ layer: "everywhere", kind: "machine", key, value }], cx);
  }

  ensureIngressInputs() {
    // Both providers' forms exist, so switching the tab never shows a card without fields.
    const all = { ...(this.ingressState.connections ?? {}) };
    for (const provider of ["gitlab", "github"]) {
      if (!Object.values(all).some((connection) => (connection.provider ?? "gitlab") === provider)) {
        all[provider] = { provider, enabled: true };
      }
    }
    for (const [name, connection] of Object.entries(all)) {
      if (this.connectionInputs[name]) continue;
      const provider = InputState.new({ placeholder: "gitlab" });
      const apiBase = InputState.new({
        placeholder: (connection.provider ?? "gitlab") === "github" ? "https://api.github.com" : "https://host/api/v4",
      });
      const token = InputState.new({ placeholder: "paste the token" });
      provider.set_value(connection.provider ?? "");
      apiBase.set_value(connection.api_base_url ?? ((connection.provider ?? "gitlab") === "github" ? "https://api.github.com" : ""));
      // A configured token shows as a mask; the field is where a new one is pasted.
      token.set_value(connection.token_ref ? "********" : "");
      token.on("focus", () => { if (token.content().text === "********") token.set_value(""); });
      token.on("change", (_e, cx) => { this.dirty.add("token"); cx.notify(); });
      provider.on("blur", (_e, cx) => this.saveConnection(name, { provider: provider.content().text.trim() }, cx));
      // Typing marks the connection unsaved; Save writes it, like the token and the interval.
      apiBase.on("change", (_e, cx) => { this.dirty.add("endpoint"); cx.notify(); });
      const save = (cx) => {
        const value = token.content().text.trim();
        if (!value) { token.set_value(connection.token_ref ? "********" : ""); return; }
        if (value === "********") return;
        this.saveToken(name, value, cx);
      };
      token.on("blur", (_e, cx) => save(cx));
      token.on("submit", (_e, cx) => save(cx));
      this.connectionInputs[name] = { provider, apiBase, token };
    }
    for (const name of Object.keys(this.sourceInputs)) {
      if (!(this.ingressState.sources ?? {})[name]) {
        delete this.sourceInputs[name];
        this.sourceDirty.delete(name);
        delete this.sourceErrors[name];
      }
    }
    for (const [name, source] of Object.entries(this.ingressState.sources ?? {})) {
      const existing = this.sourceInputs[name];
      if (existing) {
        // A refresh never overwrites an edit the person has not saved yet.
        if (!this.sourceDirty.has(name) && existing.since.content().text !== String(source.since ?? "")) {
          existing.since.set_value(source.since ?? "");
        }
        continue;
      }
      const since = InputState.new({ placeholder: "2026-12-01T00:00:00Z" });
      const replaySince = InputState.new({ placeholder: "since (ISO)" });
      const replayUntil = InputState.new({ placeholder: "until (ISO)" });
      since.set_value(source.since ?? "");
      since.on("change", (_e, cx) => { this.sourceDirty.add(name); cx.notify(); });
      this.sourceInputs[name] = { since, replaySince, replayUntil };
    }
  }

  saveConnection(name, patch, cx) {
    this.saveIngress({ connection: name, value: { ...(this.ingressState.connections?.[name] ?? {}), ...patch } }, cx);
  }

  /** Save what was edited on the connection: the token first, then the interval. */
  saveConnectionFields(name, cx) {
    // The click's cx is gone after the first await: the save runs in its own spawn.
    cx.spawn(async (cx) => { try { await this.flushConnection(name, cx); } catch { /* the card shows it */ } });
  }

  /** What the connection card holds, written: the vault entry, the connection, the interval. */
  async flushConnection(name, cx) {
    try {
      // The connection first: the vault entry names it, and the service refuses a token for a
      // connection that does not exist yet.
      if (this.dirty.has("endpoint") || this.dirty.has("token") || this.dirty.has("every")) {
        const inputs = this.connectionInputs[name];
        const value = {
          provider: this.pullProvider,
          api_base_url: inputs?.apiBase.content().text.trim() ?? "",
          enabled: true,
        };
        await this.post("/settings/workspace/write", { kind: "ingress", connection: name, value });
      }
      if (this.dirty.has("token")) {
        const value = this.connectionInputs[name]?.token.content().text.trim() ?? "";
        if (value && value !== "********") {
          await this.post("/v1/secret", { name: `${name}-token`, value, connection: name });
          this.connectionInputs[name]?.token.set_value("********");
        }
      }
      if (this.dirty.has("every")) {
        const value = this.pollEvery.content().text.trim();
        if (value) await this.post("/settings/workspace/write", { kind: "ingress", every: value });
      }
      this.dirty.clear();
      await this.readSnapshotState(cx);
    } catch (error) { this.error = String(error?.message ?? error); throw error; }
    cx.notify();
  }

  /** The field is the token itself: it goes into the vault, and the config keeps its name. */
  saveToken(name, value, cx) {
    const ref = `${name}-token`;
    cx.spawn(async (cx) => {
      try {
        await this.post("/v1/secret", { name: ref, value, connection: name });
        this.connectionInputs[name]?.token.set_value("********");
      } catch (error) { this.tokenError = String(error?.message ?? error); }
      cx.notify();
    });
  }

  saveSource(name, patch, cx) {
    this.saveIngress({ source: name, value: { ...(this.ingressState.sources?.[name] ?? {}), ...patch } }, cx,
      (message) => this.setSourceError(name, message));
  }

  /** A row's own error: shown next to the row that caused it, cleared when that action runs again. */
  setSourceError(name, message) {
    const next = { ...this.sourceErrors };
    if (message) next[name] = message;
    else delete next[name];
    this.sourceErrors = next;
  }

  addConnection(cx) {
    const name = this.newConnection.content().text.trim() || this.pullProvider;
    if (this.ingressState.connections?.[name]) return;
    const connection = { provider: this.pullProvider, enabled: true };
    this.ingressState = { ...this.ingressState, connections: { ...(this.ingressState.connections ?? {}), [name]: connection } };
    this.ensureIngressInputs();
    this.saveIngress({ connection: name, value: connection }, cx);
    this.newConnection.set_value("");
  }

  addRepo(cx) {
    const repo = this.newSource.content().text.trim();
    if (!repo) return;
    // A repository is already read when any source lists it, whatever that source is called.
    const existing = Object.entries(this.ingressState.sources ?? {})
      .find(([name, source]) => name === repo || (source.repos ?? []).includes(repo));
    if (existing) { this.sourceError = `${repo} 已经在列表里（${existing[0]}）`; cx.notify(); return; }
    // The card may hold a connection the person has typed but not saved: it is saved first, so the
    // repository belongs to it exactly as it would on a page whose connection is already there.
    cx.spawn(async (cx) => {
      try {
        const name = this.pullConnection() || this.pullProvider;
        if (this.dirty.size) await this.flushConnection(name, cx);
        const connection = this.pullConnection();
        if (!connection) { this.sourceError = "先在上面加一个连接"; cx.notify(); return; }
        const source = {
          connection, repos: [repo], kinds: ["merge_request"], states: ["opened"],
          space: this.pullSpace ?? "", enabled: true,
        };
        this.sourceError = null;
        this.ingressState = { ...this.ingressState, sources: { ...(this.ingressState.sources ?? {}), [repo]: source } };
        this.ensureIngressInputs();
        this.saveIngress({ source: repo, value: source }, cx);
        this.newSource.set_value("");
      } catch (error) { this.sourceError = String(error?.message ?? error); }
      cx.notify();
    });
  }

  pullConnection() {
    const entry = Object.entries(this.ingressState.connections ?? {})
      .find(([, connection]) => (connection.provider ?? "gitlab") === this.pullProvider);
    return entry?.[0] ?? "";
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

  appRow(...args) { return appRow(this, ...args); }


  pollNow(name, cx) {
    // A poll is a read: it does not wait behind the writes, and it always clears its own state.
    this.polling = name;
    this.setSourceError(name, null);
    cx.spawn(async (cx) => {
      try {
        await this.post("/source/poll", { name });
        this.setSourceError(name, null);
        await this.readSnapshotState(cx);
      } catch (error) {
        this.setSourceError(name, String(error?.message ?? error));
      } finally {
        this.polling = null;
      }
      cx.notify();
    });
  }

  /** Save the source's one-time backfill window; an empty field clears it. */
  saveSourceSince(name, cx) {
    const inputs = this.sourceInputs[name];
    const since = inputs?.since.content().text.trim() ?? "";
    this.setSourceError(name, null);
    cx.spawn(async (cx) => {
      try {
        await this.post("/settings/workspace/write", { kind: "ingress", source: name, value: { since: since || null } });
        this.setSourceError(name, null);
        this.sourceDirty.delete(name);
        await this.readSnapshotState(cx);
      } catch (error) {
        this.setSourceError(name, String(error?.message ?? error));
      }
      cx.notify();
    });
  }

  /** Pause or resume automatic polling for one source. */
  togglePause(name, cx) {
    const source = this.ingressState.sources?.[name];
    if (!source) return;
    const paused = !source.paused;
    this.ingressState = { ...this.ingressState, sources: { ...(this.ingressState.sources ?? {}), [name]: { ...source, paused } } };
    // Partial update: the service merges it, so another field changed since the snapshot stays.
    this.setSourceError(name, null);
    this.saveIngress({ source: name, value: { paused } }, cx, (message) => this.setSourceError(name, message));
    cx.notify();
  }

  /** Poll one source over an explicit window, without changing its steady-state window. */
  replayNow(name, cx) {
    const inputs = this.sourceInputs[name];
    const since = inputs?.replaySince.content().text.trim() ?? "";
    const until = inputs?.replayUntil.content().text.trim() ?? "";
    if (!since) { this.setSourceError(name, "Replay needs since"); cx.notify(); return; }
    this.polling = name;
    this.setSourceError(name, null);
    cx.spawn(async (cx) => {
      try {
        await this.post("/source/poll", { name, ...(since ? { since } : {}), ...(until ? { until } : {}) });
        this.setSourceError(name, null);
        await this.readSnapshotState(cx);
      } catch (error) {
        this.setSourceError(name, String(error?.message ?? error));
      } finally {
        this.polling = null;
      }
      cx.notify();
    });
  }

  spaceOfRepo(...args) { return spaceOfRepo(this, ...args); }

  routedRepos(...args) { return routedRepos(this, ...args); }

  unmappedRepos(...args) { return unmappedRepos(this, ...args); }


  connectionGuide(...args) { return connectionGuide(this, ...args); }

  spaceHint(...args) { return spaceHint(this, ...args); }

  connectionCard(...args) { return connectionCard(this, ...args); }


  exampleBox(...args) { return exampleBox(this, ...args); }

  scopeGroup(...args) { return scopeGroup(this, ...args); }

  exampleSection(...args) { return exampleSection(this, ...args); }

  examples(...args) { return examples(this, ...args); }

  pullExamples(...args) { return pullExamples(this, ...args); }

  saveIngress(patch, cx, onError) {
    this.write([{ kind: "ingress", ...patch }], cx, onError);
  }

  removeSource(name, cx) {
    const sources = { ...(this.ingressState.sources ?? {}) };
    delete sources[name];
    delete this.sourceInputs[name];
    delete this.sourceErrors[name];
    this.sourceDirty.delete(name);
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

  close() { this.flushPolicySave(this._cx); closeOverlay(props().overlay); }



  roleSummary(...args) { return roleSummary(this, ...args); }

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

  modelControl(...args) { return modelControl(this, ...args); }

  syncModelChoices(cx) {
    for (const [role, coord] of [["assistant", this.assistantCoord], ...this.runnerCoords.entries()]) {
      if (!coord) continue;
      const model = coord.sel.model;
      if (this.modelSigs.get(role) === model) continue;
      this.modelSigs.set(role, model);
      if (role === "assistant") this.saveAssistant({ model: model ?? "default" }, cx);
      else this.saveRole(role, { model: model ?? "" }, cx);
    }
  }

  assistant(...args) { return assistant(this, ...args); }

  syncRunner(roleId) {
    this.runnerRole = roleId;
    this.modelMenu = null;
  }

  runnerRows(...args) { return runnerRows(this, ...args); }

  driver(...args) { return driver(this, ...args); }

  incomingSection(...args) { return incomingSection(this, ...args); }

  incomingBody(...args) { return incomingBody(this, ...args); }

  taskSection(...args) { return taskSection(this, ...args); }

  notifySection(...args) { return notifySection(this, ...args); }

  /** The Spaces rail, in order; the tab opens on its first item. */
  workspaceRail() {
    return [["incoming", "Incoming"], ["task", "Task"], ["notify", "Notify"], ["machines", "Machines"]];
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

  scopeHeader(...args) { return scopeHeader(this, ...args); }

  spaceControl(...args) { return spaceControl(this, ...args); }

  spaceList(...args) { return spaceList(this, ...args); }

  scopeMenu(...args) { return scopeMenu(this, ...args); }

  taskBody(...args) { return taskBody(this, ...args); }

  notifyBody(...args) { return notifyBody(this, ...args); }

  workspaceBody(...args) { return workspaceBody(this, ...args); }

  provenance(...args) { return provenance(this, ...args); }

  stepper(...args) { return stepper(this, ...args); }

  machinesSection(...args) { return machinesSection(this, ...args); }

  machinesBody(...args) { return machinesBody(this, ...args); }

  machineBody(...args) { return machineBody(this, ...args); }

  machineControl(...args) { return machineControl(this, ...args); }

  healthBlock(...args) { return healthBlock(this, ...args); }

  diagnostics(t) {
    return v_flex()
      .child(pageHeading("Diagnostics", "Paths and service state; runtime data is not editable here."))
      .child(settingRow("Config directory", "Assistant, roles, ingress and workspace configuration.",
        div().text_size(TEXT.label).text_color(t.dim).child(copyable("~/.config/collie", { size: TEXT.label, color: t.dim, select: true }))))
      .child(settingRow("State directory", "Ledger, queue, ingress snapshot, pending notifications and the API address.",
        div().text_size(TEXT.label).text_color(t.dim).child(copyable("~/.local/state/collie", { size: TEXT.label, color: t.dim, select: true }))))
      .child(settingRow("Event ingress", "Native POST /v1/ingress on the service's API, whose address is in api.json; external events are read from connections, never pushed.",
        div().text_size(TEXT.label).text_color(t.dim).child(copyable("api.json", { size: TEXT.label, color: t.dim }))));
  }

  pullPage(...args) { return pullPage(this, ...args); }

  pushPage(...args) { return pushPage(this, ...args); }

  topTab(t, id, label) {
    const on = this.tab === id;
    return div().id(`collie-settings-tab-${id}`).h(30).px(12).flex().items_center().rounded(RADIUS.card)
      .when(on, (el) => el.bg(t.raised))
      .cursor_pointer().hover((s) => s.bg(on ? t.raised : t.hover))
      .on_click((_e, cx) => {
        this.tab = id;
        this.section = id === "collaboration" ? "assistant" : id === "ingress" ? "push"
          : id === "workspace" ? this.workspaceRail()[0][0] : "diagnostics";
        if (id === "workspace") this.loadWorkspace(cx);
        cx.notify();
      })
      .child(div().text_size(TEXT.body).text_color(on ? t.foreground : t.muted).child(copyable(label, { size: TEXT.body, color: on ? t.foreground : t.muted })));
  }

  providerItem(t, provider, label) {
    const on = this.section === "pull" && this.pullProvider === provider;
    return h_flex().id(`collie-settings-pull-${provider}`).h(30).gap(8).px(8).flex_none().items_center().rounded(RADIUS.card)
      .when(on, (el) => el.bg(t.raised))
      .cursor_pointer().hover((s) => s.bg(on ? t.raised : t.hover))
      .on_click((_e, cx) => { this.section = "pull"; this.pullProvider = provider; this.repoSpaceOpen = null; cx.notify(); })
      .child(div().flex_1().text_size(TEXT.label).text_color(on ? t.foreground : t.muted)
        .child(copyable(label, { size: TEXT.label, color: on ? t.foreground : t.muted })));
  }

  sidebar(t) {
    const item = (id, label, badge = null) => this.navItem(t, id, label, null, badge);
    if (this.tab === "ingress") return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border)
      .child(item("push", "Client"))
      .child(this.providerItem(t, "gitlab", "GitLab"))
      .child(this.providerItem(t, "github", "GitHub"));
    if (this.tab === "workspace") return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border)
      .children(this.workspaceRail().map(([id, label]) => item(id, label)));
    if (this.tab === "system") return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border).children([item("diagnostics", "Diagnostics")]);
    return v_flex().flex_none().w(190).h_full().p(10).gap(2).border_r(1).border_color(t.border)
      .child(div().px(8).pt(6).pb(4).text_size(TEXT.label).font_medium().text_color(t.dim).child(copyable("System", { size: TEXT.label, color: t.dim })))
      .child(item("assistant", "Assistant"))
      .child(item("driver", "Driver"))
      .child(div().h(1).mx(8).my(6).bg(t.border))
      .child(div().px(8).pt(2).pb(4).text_size(TEXT.label).font_medium().text_color(t.dim).child(copyable("User", { size: TEXT.label, color: t.dim })))
      .child(item("roles", "Roles"))
      .child(item("playbooks", "Playbooks"));
  }

  definitionFiles(...args) { return definitionFiles(this, ...args); }

  definitionDirectory(...args) { return definitionDirectory(this, ...args); }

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
    this.write([{ kind: "definition", ...payload }], cx);
    cx.spawn(async (cx) => {
      try {
        await done(cx);
        this.definitionError = null;
      } catch (error) { this.definitionError = String(error?.message ?? error); }
      this.flashSaved(cx);
      cx.notify();
    });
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
        await writeTextFile(path, kind === "roles" ? blankRoleText(id) : blankPlaybookText(id), null);
        await this.load();
        this.viewTab = kind === "roles" ? "runner" : "prompt";
        this.confirmDelete = false;
        this.openDefinition(kind, path, cx);
        this.flashSaved(cx);
      } catch (error) { this.definitionError = String(error?.message ?? error); }
      cx.notify();
    });
  }

  editorTab(...args) { return editorTab(this, ...args); }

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
        await exec("rm", [doc.file]);
        this.doc = null;
        delete this.picks[doc.kind];
        this.fileEditor.set_value("");
        this.fileNameInput.set_value("");
        await this.load();
        this.flashSaved(cx);
      } catch (error) { this.definitionError = String(error?.message ?? error); }
      cx.notify();
    });
  }

  deleteConfirm(...args) { return deleteConfirm(this, ...args); }

  definitionEditor(...args) { return definitionEditor(this, ...args); }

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
    cx.spawn(async (cx) => {
      try {
        const dir = doc.file.slice(0, doc.file.lastIndexOf("/"));
        let file = doc.file;
        const next = `${dir}/${name}`;
        if (next !== file) {
          if (await readTextFile(next) !== null) throw new Error(`${name} already exists`);
          await exec("mv", [file, next]);
          file = next;
          this.doc = { ...this.doc, file };
          this.picks[doc.kind] = file;
        }
        await writeTextFile(file, text, doc.original);
        this.doc = { ...this.doc, file, original: text };
        this.fileNameInput.set_value(name);
        await this.load();
        const role = doc.kind === "roles" ? this.roles.find((item) => item.file === file) : null;
        this.doc = { ...this.doc, roleId: role?.name ?? null };
        if (role) this.syncRunner(role.name);
        this.definitionError = null;
        this.flashSaved(cx);
      } catch (error) { this.definitionError = String(error?.message ?? error); }
      cx.notify();
    });
  }

  filePicker(...args) { return filePicker(this, ...args); }

  definitionPage(...args) { return definitionPage(this, ...args); }

  navItem(t, id, label, icon = null, badge = null) {
    const on = this.section === id;
    return h_flex().id(`collie-settings-${id}`).h(30).gap(8).px(8).flex_none().items_center().rounded(RADIUS.card)
      .when(on, (el) => el.bg(t.raised))
      .cursor_pointer().hover((s) => s.bg(on ? t.raised : t.hover))
      .on_click((_e, cx) => {
        this.flushPolicySave(cx);
        this.section = id;
        if (id === "driver") this.syncRunner("driver");
        if (id === "roles" && this.doc?.kind === "roles" && this.doc.roleId) this.syncRunner(this.doc.roleId);
        // The three Workspace groups read two different service routes.
        if (id === "machines") this.loadMachines(cx);
        else if ((id === "task" || id === "notify" || id === "incoming") && !this.workspace) this.loadWorkspace(cx);
        cx.notify();
      })
      .when(Boolean(icon), (el) => el.child(svg(icon).size(14).text_color(on ? t.accent : t.dim)))
      .child(div().flex_1().text_size(TEXT.body).text_color(on ? t.foreground : t.muted).child(copyable(label, { size: TEXT.body, color: on ? t.foreground : t.muted })))
      .when(Boolean(badge), (el) => el.child(div().h(16).px(5).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child(copyable(badge, { size: 10, color: t.dim }))));
  }

  body(t) {
    if (this.section === "roles") return this.definitionPage(t, "roles", this._cx);
    if (this.section === "playbooks") return this.definitionPage(t, "playbooks", this._cx);
    if (this.section === "assistant") return this.assistant(t);
    if (this.section === "driver") return this.driver(t);
    if (this.section === "push") return this.pushPage(t);
    if (this.section === "pull") return this.pullPage(t);
    if (this.section === "incoming") return this.incomingSection(t);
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
      .child(this.topTab(t, "collaboration", "Harness"))
      .child(this.topTab(t, "ingress", "Connectors"))
      .child(this.topTab(t, "workspace", "Spaces"))
      .child(this.topTab(t, "system", "Systems"));
    const content = div().relative().flex_1().min_w(0).h_full()
      .child(div().id("collie-settings-body").size_full().overflow_y_scroll()
        .child(div().px(28).py(22)
          .child(this.body(t))
          .when(this.error, (el) => el.child(div().pt(16).text_size(TEXT.label).text_color(t.ansi1).child(copyable(this.error, { color: t.ansi1, select: true }))))))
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

export default guardView(InboxSettings, "collie-settings");
