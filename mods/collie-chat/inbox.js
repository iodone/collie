// One Inbox workbench: canonical Task and Request refs, live roles, and settled history.
// All rows come from the service's Task + pending Request projection.
// A item opens on Detail, with Terminal and task-local Role / Agent views.
import { View, div, svg } from "gpui-kit";
import { TextView } from "gpui-base";
import {
  appHome, closeOverlay, exec, focused, home, layout, openOverlay, panes, props, readTextFile, run,
  setShared, shared, spaces, terminals, theme, writeTextFile, checking,
} from "herdr";
import {
  STAGE_WORD, taskTarget, taskAgents, liveRoles, attentionReason, workLabel, workSuggestions, replySuggestion, replyAction,
  itemGroup, itemRef, itemStage, taskTitle, todoReason, originLabel, filterBySpace,
} from "./lib/inbox-queue.js";
import { projectWork } from "./core/inbox-projection.js";
import { replyPayload } from "./core/reply-payload.js";
import { isWorktreePath } from "./core/paths.js";
import { ownProgress, taskDot } from "./lib/item-dot.js";
import { roleName, taskRefFromName } from "./core/role-names.js";
import { assistantChatTarget } from "./core/spaces.js";
import { openViewer } from "./lib/artview.js";
import { guardView } from "./lib/log.js";
import { client } from "./lib/collie-client.js";
import { receiptMarkdown, receiptLabel, receiptTitle, receiptProofRefs } from "./core/task-receipts.js";
import { RADIUS, TEXT, plainError, toast, setSelectArmed, copyable as uiCopyable, rememberSelection, rememberedSelection } from "./lib/ui.js";
import { holdKeys } from "./keyholder.js";
import { LABELS } from "./core/labels.js";

// Every selectable word in Inbox goes through copyable(): its selection must reach the page
// that owns the cmd-c handler, or the first copy on a freshly opened item finds nothing.
let renderingView = null;
function copyable(value, options) {
  const owner = renderingView;
  return uiCopyable(value, options).on_selection_change((selection) => owner?.noteSelection(selection));
}

const v = () => div().flex().flex_col();
const h = () => div().flex().flex_row();
// One door to the service: the client. A mod runs in a sandbox with no network of its own, so the
// client goes out through Herdr's bridge — `exec` of the installed `collie` — and says what a
// failure was: refused, unreachable, malformed or timed out.
let api = null;
const apiClient = () => (api ??= client({ exec, bin: `${appHome()}/bin/collie` }));
const item = () => shared("collie.item") ?? null;
const actionItem = () => shared("collie.action") ?? item() ?? {};
function setSharedIfChanged(key, value) {
  if (JSON.stringify(shared(key)) === JSON.stringify(value)) return false;
  setShared(key, value);
  return true;
}
const currentSpaceId = () => focused()?.space ?? spaces().find((space) => space.active)?.id ?? null;
function closeSpaceFilterOverlay() {
  const id = shared("collie.spaceFilterOverlay");
  if (id) closeOverlay(id);
  setShared("collie.spaceFilterOverlay", null);
}
function closeActionOverlay() {
  const id = shared("collie.actionOverlay");
  if (id) closeOverlay(id);
  setShared("collie.actionOverlay", null);
}
function closeAcceptOverlay() {
  const id = shared("collie.acceptOverlay");
  if (id) closeOverlay(id);
  setShared("collie.acceptOverlay", null);
}

// The item page: collie's task view nodes (the same ids in layouts/collie.json).
const STACK = "collie", LIST = "collie-list", ITEM = "collie-item";
const HEAD = "collie-item-head", BODY = "collie-item-body";
const TERM = "collie-item-term", DETAIL = "collie-item-detail", RECEIPTS = "collie-item-receipts";
const EDGE = 12;
const ID_FONT = "JetBrains Mono";
const RECEIPTS_EVERY = 15000;

function find(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) { const hit = find(child, id); if (hit) return hit; }
  return null;
}

const isLive = (address) => Boolean(address) && terminals().some((k) => k.address === address && k.state === "live");
const receiptsKeyOf = (target) => `${target?.machine ?? ""}|${target?.folder ?? ""}|${target?.ref ?? ""}`;

// The % done a working item shows: its agent's own report first (as the agent reports), else collie's.
function pctOf(target) {
  const own = ownProgress([target?.terminal]);
  const done = target?.progress?.done;
  return typeof own?.pct === "number" ? own.pct : typeof done === "number" ? done : null;
}

// Minutes the agent said are left (collie task status), counted down while it works.
function minutesLeft(progress) {
  if (typeof progress?.left !== "number") return null;
  const left = Math.max(0, progress.left - ((progress.paused_at ?? Date.now()) - (progress.at ?? Date.now())));
  return left < 60000 ? 0 : Math.ceil(left / 60000);
}

const shortLeft = (minutes) => minutes == null ? null : minutes < 1 ? "<1m" : minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;

// A tab is named by its role: Driver, Reviewer, Verifier; a sub-agent with no role of its own is a
// Helper. Two of one role are numbered.
const roleTabName = (agent, agents) => {
  const roleOf = (item) => item.role ?? "helper";
  const base = roleName(roleOf(agent), agent.task ?? taskRefFromName(agent.name));
  const same = agents.filter((item) => roleOf(item) === roleOf(agent));
  return same.length <= 1 ? base : `${base} ${same.findIndex((item) => item.address === agent.address) + 1}`;
};

function agentHistoryLog(agent) {
  if (agent?.log?.path && agent.log.kind) return agent.log;
  try {
    const saved = JSON.parse(agent?.labels?.[LABELS.resume] ?? "null");
    return saved?.log && saved?.kind ? { path: saved.log, kind: saved.kind } : null;
  } catch { return null; }
}

const stageOf = (work, target) => itemStage(work, liveRoles(target, terminals()));

// What the Receipts view and the header read (shared "tasks.thread" / "tasks.thread.receipts").
function threadOf(target, work) {
  return {
    terminal: target?.terminal ?? null,
    task: target?.ref ?? work?.task_ref ?? null,
    title: target?.title ?? null,
    key: target?.key ?? null,
    log: target?.log ?? null,
    note: target?.note ?? null,
    at: Date.now(),
  };
}

const FOCUS_KEY = "tasks.focus";
function focusInboxView(view) {
  setShared(FOCUS_KEY, { view, at: Date.now() });
  holdKeys("tasks");
}

function selectPage(child) {
  run("layout.select", { stack: "panel-body", child: STACK });
  run("layout.select", { stack: STACK, child: ITEM });
  if (child) run("layout.select", { stack: BODY, child });
  run("layout.show", { id: "panel" });
}

function backToInbox() {
  run("layout.select", { stack: STACK, child: LIST });
  focusInboxView("queue");
}

// One layout block shows the selected driver or Role agent, including read-only history.
// Writes are optimistic-concurrency checked so a concurrent layout edit is never overwritten.
async function pointContent(content, cx) {
  const path = `${appHome()}/layouts/${shared("layout")}.json`;
  for (let i = 0; ; i++) {
    const text = await readTextFile(path);
    const tree = JSON.parse(text ?? "null"), body = find(tree, BODY);
    if (!body) throw new Error("This layout has no item terminal.");
    const node = { id: TERM, type: "block", content };
    const at = body.children.findIndex((child) => child.id === TERM);
    if (at < 0) body.children.push(node); else body.children[at] = node;
    try { await writeTextFile(path, JSON.stringify(tree, null, 2), text); break; }
    catch (e) { if (i >= 2) throw e; }
  }
  // The app loads a block when it is selected, so it has to be shown before the wait — waiting
  // first asked for something nothing had asked the app to load yet, and every first click failed.
  selectPage(TERM);
  for (let i = 0; i < 30 && !shows(content); i++) {
    await new Promise((done) => cx.timer.after(100, () => done()));
  }
  if (!shows(content)) throw new Error("Herdr didn't load the selected agent.");
}

/** Whether the item terminal already shows this content. The app fills a block's content out when
 *  it loads it, so the terminal it names is what is compared — not the whole object. */
function shows(content) {
  const now = find(layout(), TERM)?.content;
  return terminalOf(now) === terminalOf(content) && terminalOf(content) !== null;
}

function terminalOf(content) {
  return content?.props?.terminal ?? content?.terminal ?? null;
}

async function showTerminal(cx, agent = null, name = "Terminal") {
  const address = agent?.address ?? item()?.target?.terminal ?? null;
  const finished = agent?.state === "finished";
  if (!address || (!finished && !isLive(address))) return;
  try {
    const content = finished
      ? { mod: "collie-chat", props: { terminal: address, thread: true, title: name, log: agentHistoryLog(agent) } }
      : { terminal: address };
    if (finished && !content.props.log) throw new Error("This terminal has no readable session history.");
    setShared("collie.item.agent", agent?.address ?? null);
    // Already showing this terminal: just select it. pointContent selects it itself.
    if (shows(content)) selectPage(TERM);
    else await pointContent(content, cx);
    // Stay in Inbox: the Driver tab is a page in the panel, not a jump to the terminal's pane.
  } catch (e) {
    toast({ title: "Agent view didn't open", body: plainError(e), level: "error" });
  }
}

function showDetail() {
  setShared("collie.item.agent", null);
  selectPage(DETAIL);
}

/** The open item belongs to the Space it was opened in: another Space's is not this one's. */
function staleItem() {
  const open = item();
  const space = currentSpaceId();
  return Boolean(open?.space) && Boolean(space) && open.space !== space;
}

/** A Space switch leaves the item page: Inbox shows the list of the Space now shown. */
function leaveStaleItem() {
  closeActionOverlay();
  closeAcceptOverlay();
  setShared("collie.item", null);
  setShared("collie.item.agent", null);
  setShared("tasks.thread", null);
  setShared("tasks.thread.receipt", null);
  setShared("tasks.thread.receipts", null);
  backToInbox();
}

// A item always opens on Detail; Terminal and Role views are explicit choices.
function openItem(work, target, receipt, _cx, showReceipt = false) {
  setShared("collie.item", { work, target, receipt, space: currentSpaceId(), at: Date.now() });
  setShared("collie.item.agent", null);
  setShared("tasks.thread.receipt", showReceipt ? receipt : null);
  setShared("tasks.thread", threadOf(target, work));
  if (!work.task_ref) setShared("tasks.thread.receipts", null);
  else if (!target?.ref) setShared("tasks.thread.receipts", {
    ref: work.task_ref,
    machine: target?.machine ?? null,
    list: receipt ? [receipt] : [],
  });
  selectPage(showReceipt ? RECEIPTS : DETAIL);
  focusInboxView("head");
}

/** The Inbox projection, or no snapshot when it is the same as at `hash` ("" the first read). */
async function loadInbox(hash) {
  const answer = await apiClient().inboxChanged(hash);
  if (answer?.unchanged) return { hash: answer.hash ?? hash, snapshot: null };
  return { hash: answer?.hash ?? hash, snapshot: answer?.data };
}

async function navigation(works, groups) {
  const linked = works.filter((work) => work.task_ref);
  const entries = await Promise.all(linked.map(async (work) => {
    const receipt = work.receipt ?? null;
    let target = taskTarget(work, groups);
    if (target && (!target.start || !target.worktree)) {
      try {
        const detail = await apiClient().task(["show", target.ref, "--folder", target.folder, "--json"]);
        target = taskTarget(work, groups, detail);
      } catch { /* keep the list-only target */ }
    }
    return [work.id, { target, receipt }];
  }));
  return new Map(entries);
}

function filterAction(id, label, selected, onClick, t) {
  return h().id(id).h(24).px(9).flex_none().items_center().justify_center().rounded(6)
    .text_size(12).bg(selected ? t.selected : t.chrome).text_color(selected ? t.foreground : t.muted)
    .cursor_pointer().hover((s) => s.bg(selected ? t.selected : t.hover).text_color(t.foreground))
    .on_click((e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); })
    .child(label);
}

// Work state chips: semantic color, not a gray label. Accept dialogs keep the green tick's color.
function stateColor(t, stage, need = null) {
  if (stage === "needs") return need === "ready" ? t.ansi2 : t.ansi1;
  if (stage === "todo") return t.accent;
  if (stage === "working") return t.ansi3;
  return t.ansi2;
}

function stateChip(t, work, target) {
  const live = liveRoles(target, terminals());
  const stage = itemStage(work, live);
  const need = attentionReason(work, live);
  const color = stateColor(t, stage, need);
  return h().flex_none().h(16).px(5).items_center().rounded(4).bg(color + "1f")
    .text_size(11).font_medium().text_color(color).child(workLabel(work, live));
}

// The person's actions are Accept / Reply / Close. Reply focuses Assistant and fills a draft
// with the current Task, expected action and references; it never sends automatically.
function assistantChat(spaceId) {
  const all = spaces();
  // A Space id may carry a machine prefix in the window and none in the service's facts; both
  // name the same Space, so they are compared by their last segment.
  const bare = (id) => String(id ?? "").split("/").pop();
  const wanted = bare(spaceId);
  // Reply answers the Item's own Space. It never falls back to the focused one: that is how a
  // Item with no Space ended up replying through another Space's Assistant.
  const space = wanted === "" ? null : all.find((item) => bare(item.id) === wanted) ?? null;
  return assistantChatTarget(space, terminals(), panes());
}

// Reply drafts use the chat pane's native fill request; no text is sent automatically.
function replyContext(work, target, receipt, message, turnId) {
  const live = liveRoles(target, terminals());
  const refs = [
    work.task_ref ? `当前 Task：${itemRef(work, target)}` : null,
    work.request_id ? `Request：${work.request_id}` : null,
    receipt?.id ? `Receipt：${receipt.id}` : null,
    `Turn：${turnId}`,
  ].filter(Boolean);
  const lines = [
    `当前状态：${workLabel(work, live)}`,
    `预计动作：${replyAction(work, live)}`,
    ...refs,
    "", message,
    "请根据这条 Reply 继续处理；需要人做选择时创建新的 Request，等待我回复。高风险动作仍须遵守结构化授权护栏。",
  ];
  return lines.join("\n");
}

const freshTurnId = (kind) => `inbox-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * Reply: show the Item's Space and its Assistant, and leave the draft there, unsent.
 *
 * Nothing here awaits. A click's context stops answering after its first await, so a Reply that
 * waited for a pane silently stalled: the chat pane is there when the Assistant is in Chat mode,
 * and has to be brought back by the pane header's switch when it is in Terminal mode.
 */
function replyToAssistant(work, target, receipt, option = null) {
  if (!work?.space) {
    // Without a Space there is no Assistant to answer through, and guessing one is how a reply
    // reached the wrong Space. Say what is missing instead.
    toast({
      title: "这条 Inbox 条目没有 Space",
      body: `${work?.task_ref ?? work?.request_id ?? work?.id ?? "它"} 没有 Space 归属，Reply 找不到它的 Assistant。`,
      level: "error",
    });
    return false;
  }
  const chat = assistantChat(work.space);
  if (!chat?.tab) {
    toast({ title: "这个 Space 没有 Assistant", body: `${work.space} 里没有 Assistant 终端。`, level: "error" });
    return false;
  }
  const owner = spaces().find((item) => item.tabs.some((tab) => tab.id === chat.tab)) ?? null;
  if (owner && !owner.active) run("space.select", { id: owner.id });
  run("tab.select", { id: chat.tab });

  const live = liveRoles(target, terminals());
  const turnId = freshTurnId("reply");
  const text = replyContext(work, target, receipt, replySuggestion(work, live), turnId);
  const reply = {
    space: work.space, request_id: work.request_id ?? null,
    task_ref: work.task_ref ?? target?.ref ?? null, receipt_ref: receipt?.id ?? null,
    ...(option ? { option } : {}),
    turn_id: turnId,
  };

  if (chat.pane) {
    run("pane.focus", { pane: chat.pane });
    setShared("collie-chat.request", { pane: chat.pane, at: Date.now(), kind: "prefill", text, reply });
    closeActionOverlay();
    return true;
  }

  // Terminal mode: the Assistant's chat pane is closed and herdr.chat is cleared. The pane
  // header's Chat switch puts it back; the pane only exists afterwards, so the draft waits in
  // shared state and the next refresh hands it over.
  const own = panes().find((p) => p.terminal === chat.terminal) ?? null;
  if (!own) {
    toast({ title: "Assistant 的终端没有 pane", body: "它的 tab 还没加载；点开那个 tab 再 Reply。", level: "error" });
    return false;
  }
  run("pane.focus", { pane: own.pane });
  run("collie-pane-chat.toggle");
  setShared("collie.reply.pending", { at: Date.now(), space: work.space, text, reply });
  toast({ title: "正在把 Assistant 切回 Chat", body: "切好后草稿会自动填进去。", level: "info" });
  closeActionOverlay();
  return true;
}

/** A draft that waited for the Assistant's chat pane to come back: hand it over, or give up. */
function finishPendingReply() {
  const pending = shared("collie.reply.pending");
  if (!pending) return;
  const chat = assistantChat(pending.space);
  if (chat?.pane) {
    run("pane.focus", { pane: chat.pane });
    setShared("collie-chat.request", { pane: chat.pane, at: Date.now(), kind: "prefill", text: pending.text, reply: pending.reply });
    setShared("collie.reply.pending", null);
    toast({ title: "已跳到 Assistant chat", body: "草稿已填好，回车发送。", level: "success" });
    return;
  }
  if (Date.now() - (pending.at ?? 0) > 12000) {
    setShared("collie.reply.pending", null);
    toast({ title: "Assistant 没有切回 Chat", body: "在它的终端 pane 上点 Chat，再点一次 Reply。", level: "error" });
  }
}

function action(id, label, enabled, onClick, t) {
  return h().id(id).h(26).px(9).flex_none().items_center().justify_center().rounded(6)
    .text_size(12).text_color(enabled ? t.foreground : t.dim).border_1().border_color(t.border)
    .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); }))
    .child(label);
}

class Inbox extends View {

  init(_props, cx) {
    this.view = _props?.view ?? props()?.view ?? "queue";
    this.copyFocus = cx.focus_handle();
    this.pressAt = 0;
    this.pressPos = null;
    this.pressDragged = false;
    this.pressSelected = false;
    this.pressId = 0;
    this.pressReleased = true;
    this.lastControlDownAt = 0;
    this.pressOnControl = false;
    this.focusSeenAt = 0;
    this.selectArmed = false;
    setSelectArmed(false);
    this.selection = null;
    const kept = ["all", "needs", "todo", "working", "settled"];
    const saved = shared("inbox.filter") ?? "all";
    this.filter = kept.includes(saved) ? saved : "all";
    this.settledPage = 0;
    this.rows = [];
    this.staged = [];
    this.groups = { needs: [], todo: [], working: [], settled: [] };
    this.works = [];
    this.targets = new Map();
    this.receipts = new Map();
    this.error = null;
    this.loading = false;
    this.inboxHash = "";
    this.panelHash = "";
    this.spaceFilter = shared("inbox.spaceFilter") ?? "current";
    if (this.view === "queue") {
      try {
        this.settledOpen = localStorage.getItem("collie.settledOpen.v2") === "1";
      } catch { this.settledOpen = false; }
      try { this.folded = new Set(JSON.parse(localStorage.getItem("collie.folded") ?? "[]")); } catch { this.folded = new Set(); }
      this.consumeNotifications(cx);
      this.refresh(cx);
      cx.timer.every(3000, (cx) => { this.consumeNotifications(cx); this.refresh(cx); });
      // Herdr has no event a mod can subscribe to, so the Space and the filter are watched: both
      // are one cheap read, and a change repaints from the projection we already hold.
      this.seenSpace = currentSpaceId();
      this.seenFilter = shared("inbox.spaceFilter") ?? this.spaceFilter;
      // A Reply that had to wait for the Assistant's chat pane is finished here.
      cx.timer.every(500, () => finishPendingReply());
      cx.timer.every(250, (cx) => {
        const space = currentSpaceId();
        const filter = shared("inbox.spaceFilter") ?? this.spaceFilter;
        if (space === this.seenSpace && filter === this.seenFilter) return;
        this.seenSpace = space;
        this.seenFilter = filter;
        if (staleItem()) leaveStaleItem();
        this.restage();
        this.renderSig = null;
        cx.notify();
        this.refresh(cx);
      });
    } else if (this.view === "head") {
      // The header keeps the live terminal and the shown item's Receipts current.
      this.receiptsBusy = false;
      this.receiptsKey = null;
      this.receiptsAt = 0;
      this.agentTerms = [];
      this.agentTermsBusy = false;
      this.pollReceipts(cx);
      this.syncAgents(cx);
      cx.timer.every(3000, (cx) => { this.pollReceipts(cx); this.syncAgents(cx); cx.notify(); });
    } else if (this.view === "receipts-panel") {
      this.panel = { list: [], loading: true, error: null };
      this.panelBusy = false;
      this.loadReceiptPanel(cx);
      cx.timer.every(15000, (cx) => this.loadReceiptPanel(cx));
    }
  }

  consumeNotifications(cx) {
    if (checking() || this.notificationsBusy) return;
    this.notificationsBusy = true;
    cx.spawn(async () => {
      try {
        // The service hands over what is waiting and forgets it: a notification is shown once.
        const taken = await apiClient().get("/notifications");
        for (const note of taken?.notifications ?? []) {
          toast({ title: note.title ?? "New item", body: note.body ?? "", level: "info", timeout: 8000, action: { name: "collie", args: {} } });
        }
      } catch { /* Nothing waiting, or the service is not answering. */ }
      finally { this.notificationsBusy = false; }
    });
  }

  refresh(cx) {
    // A refresh asked for while one is running is not dropped: it runs when that one lands.
    if (this.loading) { this.dirty = true; return; }
    this.loading = true;
    cx.spawn(async (cx) => {
      let shouldNotify = false;
      try {
        const seen = await loadInbox(this.inboxHash);
        if (!seen.snapshot) {
          // Same projection as the one shown: only the countdowns move, and an earlier error is over.
          const wasError = this.error !== null;
          this.error = null;
          this.inboxHash = seen.hash;
          if (wasError) this.restage();
          const clock = this.clockSignature();
          shouldNotify = wasError || clock !== this.clockSig;
          this.clockSig = clock;
          return;
        }
        const snapshot = seen.snapshot;
        this.works = projectWork(snapshot);
        const links = await navigation(this.works, snapshot.task_groups ?? []);
        this.targets = new Map([...links].map(([id, value]) => [id, value.target]));
        this.receipts = new Map([...links].map(([id, value]) => [id, value.receipt]));
        const visible = this.restage();
        this.error = null;
        const signature = JSON.stringify([this.works, [...this.targets], [...this.receipts], visible.map((work) => work.id)]);
        const clock = this.clockSignature();
        shouldNotify = signature !== this.renderSig || clock !== this.clockSig;
        this.renderSig = signature;
        this.clockSig = clock;
        this.inboxHash = seen.hash;
        // The open item follows its Work and Task only when their data changes.
        const open = item();
        if (open?.work?.id) {
          const work = this.works.find((item) => item.id === open.work.id);
          if (work) {
            const target = this.targets.get(work.id);
            setSharedIfChanged("collie.item", { work, target, receipt: this.receipts.get(work.id), space: open.space ?? currentSpaceId(), at: open.at ?? Date.now() });
            const thread = threadOf(target, work);
            const previous = shared("tasks.thread");
            if (previous?.task === thread.task) thread.at = previous.at ?? thread.at;
            setSharedIfChanged("tasks.thread", thread);
          }
        }
      } catch (e) {
        const message = String(e?.message ?? e);
        shouldNotify = this.error !== message;
        this.rows = [];
        this.staged = [];
        this.error = message;
        this.renderSig = null;
      } finally {
        this.loading = false;
        if (shouldNotify) cx.notify();
        if (this.dirty) { this.dirty = false; this.refresh(cx); }
      }
    });
  }

  // The countdowns on working rows move with the clock, snapshot or not.
  clockSignature() {
    return JSON.stringify(this.staged.map((work) => {
      const target = this.targets.get(work.id);
      const left = work.stage === "working" ? shortLeft(minutesLeft(target?.progress)) : null;
      return [work.id, left];
    }));
  }

  // The projection holds every Space, so which rows a Space or a filter shows is a re-filter of
  // what we already have. A Space switch must not wait for the next snapshot: this is instant,
  // and refresh() follows with the fresh one.
  restage() {
    const visible = filterBySpace(this.works, shared("inbox.spaceFilter") ?? this.spaceFilter, currentSpaceId());
    this.staged = visible.map((work) => ({
      ...work, stage: stageOf(work, this.targets.get(work.id)),
    }));
    this.rows = this.rowsFor();
    this.groups = itemGroup(this.staged);
    const waiting = this.groups.needs.length, working = this.groups.working.length;
    const queue = shared("inbox.queue");
    if (queue?.waiting !== waiting || queue?.working !== working) setShared("inbox.queue", { waiting, working, at: Date.now() });
    return visible;
  }

  loadReceiptPanel(cx) {
    if (this.panelBusy) return;
    this.panelBusy = true;
    cx.spawn(async (cx) => {
      try {
        const seen = await loadInbox(this.panelHash);
        if (seen.snapshot) {
          const snapshot = seen.snapshot;
          this.works = projectWork(snapshot);
          const links = await navigation(this.works, snapshot.task_groups ?? []);
          this.targets = new Map([...links].map(([id, value]) => [id, value.target]));
          this.receipts = new Map([...links].map(([id, value]) => [id, value.receipt]));
          this.panel = { list: snapshot.receipts ?? [], loading: false, error: null };
          this.panelHash = seen.hash;
        }
      } catch (error) {
        // The next pass reads the whole projection again: the panel holds no list to show from a hash.
        this.panelHash = "";
        this.panel = { list: [], loading: false, error: String(error?.message ?? error) };
      } finally {
        this.panelBusy = false;
        cx.notify();
      }
    });
  }

  receiptPanelRow(t, receipt) {
    return h().id(`panel-receipt-${receipt.id}`).w_full().min_w(0).px(10).py(9).gap(10).items_start().rounded(RADIUS.control).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", () => { this.lastControlDownAt = Date.now(); })
      .on_click((e, cx) => {
        if (!this.acceptsClick(e)) return;
        cx.stop_propagation();
        const work = this.works.find((item) => item.task_ref === receipt.task?.id);
        if (work) openItem(work, this.targets.get(work.id), receipt, cx, true);
      })
      .child(v().flex_1().min_w(0).gap(4)
        .child(h().min_w(0).gap(8).items_center().text_size(TEXT.label)
          .child(copyable(receiptLabel(receipt), { size: TEXT.label, color: t.muted, mono: true, control: true }))
          .child(copyable(this.receiptTime(receipt), { size: TEXT.label, color: t.dim, control: true }))
          .when(Boolean(receiptProofRefs(receipt).length), (el) => el.child(copyable("Proof", { size: TEXT.label, color: t.accent, control: true }))))
        .child(div().min_w(0).text_size(13).font_medium().child(copyable(receiptTitle(receipt), { size: 13, color: t.foreground, control: true }).w_full().truncate()))
        .child(div().min_w(0).text_size(TEXT.label).text_color(t.muted).child(copyable(receipt.task?.id ?? "", { size: TEXT.label, color: t.muted, control: true }).w_full().truncate())));
  }

  receiptsPanelView(t) {
    const p = this.panel ?? { list: [], loading: true, error: null };
    return v().id("receipts-panel").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .child(v().flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2)
        .children((p.list ?? []).map((r) => this.receiptPanelRow(t, r)))
        .when(p.loading, (el) => el.child(div().p(18).text_center().child(copyable("Looking for receipts…", { size: TEXT.label, color: t.dim }))))
        .when(p.error, (el) => el.child(div().p(18).child(copyable(p.error, { size: TEXT.label, color: t.ansi1 }))))
        .when(!p.loading && !p.error && !(p.list ?? []).length, (el) => el.child(v().items_center().justify_center().p(24).gap(6)
          .child(copyable("No receipts yet", { size: TEXT.title, color: t.muted }))
          .child(copyable("Task delivery records appear here after ready.", { size: TEXT.label, color: t.dim })))));
  }

  // The shown item's durable Receipts; no terminal logs or helper output are inferred.
  pollReceipts(cx) {
    if (this.view !== "head") return;
    const current = item();
    const target = current?.target;
    const ref = target?.ref ?? current?.work?.task_ref;
    if (!ref) return;
    const key = receiptsKeyOf({ ...target, ref });
    if (this.receiptsBusy || (this.receiptsKey === key && Date.now() - this.receiptsAt < RECEIPTS_EVERY)) return;
    this.receiptsBusy = true;
    cx.spawn(async (cx) => {
      try {
        const out = await apiClient().receipts(ref).catch(() => ({}));
        const list = out.receipts ?? [];
        const value = { ref, machine: target?.machine ?? null, list };
        const active = item();
        const activeRef = active?.target?.ref ?? active?.work?.task_ref;
        if (activeRef === ref && JSON.stringify(value) !== JSON.stringify(shared("tasks.thread.receipts") ?? null)) {
          setShared("tasks.thread.receipts", value);
        }
      } finally {
        this.receiptsKey = key;
        this.receiptsAt = Date.now();
        this.receiptsBusy = false;
        cx.notify();
      }
    });
  }

  receiptsLabel() {
    const a = shared("tasks.thread.receipts"), w = shared("tasks.thread");
    const n = a && w && a.ref === w.task ? a.list.length : 0;
    return n ? `Receipts ${n}` : "Receipts";
  }

  rowsFor() {
    return this.staged.filter((work) => this.filter === "all" || work.stage === this.filter);
  }

  setFilter(filter, cx) {
    this.filter = filter;
    setShared("inbox.filter", filter);
    this.rows = this.rowsFor();
    cx.notify();
  }

  menuItem(id, label, onClick, t) {
    return h().id(id).h(28).px(8).flex_none().items_center().rounded(5).cursor_pointer()
      .text_size(TEXT.label).text_color(t.foreground).hover((s) => s.bg(t.hover))
      .on_click((e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); })
      .child(label);
  }

  actionMenuView(t) {
    const { work, target, receipt } = actionItem();
    const suggestions = workSuggestions(work, liveRoles(target, terminals()));
    return v().id("inbox-action-menu").size_full().p(4).bg(t.popover).text_color(t.foreground)
      .children(suggestions.map((suggestion, index) => {
        const onClick = (cx) => {
          if (suggestion.option === "accept") this.openAccept(work, target, receipt);
          else if (suggestion.option === "reply" || suggestion.option === "answer") {
            this.openReply(work, target, receipt, cx, suggestion.option === "answer" ? "answer" : null);
          }
          else this.answerWork(suggestion.option, cx, suggestion.message ?? "");
        };
        return this.menuItem(`inbox-${suggestion.option}-${work.id}-${index}`, suggestion.label, onClick, t);
      }));
  }

  openActionMenu(work, target, receipt) {
    setShared("collie.action", { work, target, receipt });
    const count = workSuggestions(work, liveRoles(target, terminals())).length;
    const id = openOverlay({ mod: "collie-chat", kind: "popup", frame: "none", width: 150, height: count * 32 + 8, at: "pointer", props: { view: "action-menu", workId: work.id } });
    setShared("collie.actionOverlay", id);
  }

  rowMenu(work, target, receipt, t) {
    return h().id(`inbox-actions-${work.id}`).size(26).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((e, cx) => { cx.stop_propagation(); this.openActionMenu(work, target, receipt); cx.notify(); })
      .child(svg("mods/collie-chrome/more.svg").size(15));
  }

  row(work, t) {
    const target = this.targets.get(work.id);
    const receipt = this.receipts.get(work.id) ?? work.receipt;
    const live = liveRoles(target, terminals());
    const title = taskTitle(work, target);
    const origin = originLabel(work);
    const occurrences = work.origin_info?.occurrences > 1 ? ` ×${work.origin_info.occurrences}` : "";
    const stage = itemStage(work, live);
    const need = stage === "needs" ? attentionReason(work, live) : null;
    const pct = stage === "working" ? pctOf(target) : null;
    const left = stage === "working" ? shortLeft(minutesLeft(target?.progress)) : null;
    const said = stage === "working" ? (target?.progress?.text ?? ownProgress([target?.terminal])?.msg ?? null) : null;
    const reason = stage === "needs" ? work.request?.prompt ?? work.why
      : stage === "todo" ? todoReason(work)
      : stage === "settled" ? work.why
      : said ?? work.why;
    return h().id(`inbox-${work.id}`).relative().flex_none().px(8).py(8).gap(12).items_center().rounded(8)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_mouse_down("left", () => { this.lastControlDownAt = Date.now(); })
      .on_click((e, cx) => { if (!this.acceptsClick(e)) return; cx.stop_propagation(); openItem(work, target, receipt, cx); })
      .child(v().w(14).flex_none().self_start().gap(2)
        .child(h().w(14).h(20).items_center().justify_center()
          .child(taskDot(stage === "needs" ? (need === "ready" ? "ready" : "needs") : stage, { pct, halo: stage === "needs" && need !== "ready" })))
        .when(Boolean(left), (el) => el.child(h().w(14).h(16).items_center().justify_center().whitespace_nowrap()
          .font_family(ID_FONT).text_size(11).font_semibold().text_color(t.ansi3).child(copyable(left, { size: 11, color: t.ansi3, mono: true, control: true })))))
      .child(v().flex_1().min_w(0).gap(2)
        .child(h().h(20).min_w(0).items_center()
          .child(div().flex_1().min_w(0).text_color(stage === "settled" ? t.muted : t.foreground)
            .child(copyable(title, { size: 13, color: stage === "settled" ? t.muted : t.foreground, control: true }).w_full().truncate())))
        .child(h().h(18).min_w(0).gap(6).items_center().text_size(12)
          .child(copyable(itemRef(work, target), { size: 11, color: t.dim, mono: true, control: true }))
          .child(stateChip(t, work, target))
          .when(Boolean(target?.playbook), (el) => el.child(copyable(target.playbook, { size: 11, color: t.dim, control: true })))
          .when(Boolean(origin), (el) => el.child(copyable(`${origin}${occurrences}`, { size: 12, color: t.dim, control: true })))
          .when(Boolean(reason), (el) => el.child(div().id(`inbox-reason-${work.id}`).h(18).flex_shrink_1().min_w(0).overflow_hidden()
            .text_color(t.muted)          .child(this.selectableText(`inbox-reason-text-${work.id}`, reason))))))
      .child(this.rowMenu(work, target, receipt, t));
  }

  saveUi() {
    try {
      localStorage.setItem("collie.settledOpen.v2", this.settledOpen ? "1" : "0");
      localStorage.setItem("collie.folded", JSON.stringify([...this.folded]));
    } catch {}
  }

  // A group heading (the Inbox's group()): the fold chevron in the rows' icon
  // column, the label and its count right by it.
  groupHead(t, { id, label, count, top = false, shut = false, onFold = null }) {
    return h().id(id).h(28).flex_none().px(8).gap(12).items_center().rounded(RADIUS.card).text_size(TEXT.label)
      .when(Boolean(onFold), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((e, cx) => { cx.stop_propagation(); onFold(cx); cx.notify(); }))
      .child(h().w(14).h(14).flex_none().items_center().justify_center()
        .child(svg(`mods/collie-chrome/chevron-${shut ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim)))
      .child(h().flex_1().min_w(0).gap(6).items_center()
        .child(div().min_w(0)
          .child(copyable(label, { size: top ? TEXT.body : TEXT.label, color: top ? t.foreground : t.muted, control: true }).truncate()))
        .when(count > 0, (el) => el.child(copyable(String(count), { size: TEXT.label, color: t.dim, control: true }))));
  }

  // Render a bounded Settled history; large Markdown rows otherwise exceed the render budget.
  listBody() {
    const itemRow = (work) => ({ key: `item:${work.id}`, height: 56, work });
    const settledRows = (rows) => {
      const pages = Math.max(1, Math.ceil(rows.length / 8));
      const page = Math.min(this.settledPage, pages - 1);
      const visible = rows.slice(page * 8, page * 8 + 8);
      const out = visible.map(itemRow);
      if (pages > 1) out.push({ key: `pages:settled:${page}`, height: 32, pagination: { page, pages } });
      return out;
    };
    if (this.filter !== "all") return this.filter === "settled" ? settledRows(this.rows) : this.rows.map(itemRow);
    const body = [];
    for (const stage of ["needs", "todo", "working"]) {
      const rows = this.groups[stage] ?? [];
      const shut = this.folded.has(stage);
      body.push({ key: `group:${stage}`, height: 28, group: { id: `collie-group-${stage}`, label: STAGE_WORD[stage], count: rows.length, top: stage === "needs", shut,
        onFold: () => {
          const folded = new Set(this.folded);
          if (shut) folded.delete(stage); else folded.add(stage);
          this.folded = folded;
          this.saveUi();
        } } });
      if (!shut) body.push(...rows.map(itemRow));
    }
    const settled = this.groups.settled ?? [];
    body.push({ key: "group:settled", height: 28, group: { id: "collie-group-settled", label: STAGE_WORD.settled, count: settled.length, shut: !this.settledOpen,
      onFold: () => { this.settledOpen = !this.settledOpen; this.saveUi(); } } });
    if (this.settledOpen) body.push(...settledRows(settled));
    return body;
  }

  spaceFilterLabel() {
    if ((shared("inbox.spaceFilter") ?? this.spaceFilter) === "all") return "All spaces";
    const id = currentSpaceId();
    return spaces().find((space) => space.id === id)?.name ?? id ?? "No space";
  }

  spaceOptions() {
    const current = currentSpaceId();
    const list = spaces().filter((space) => !isWorktreePath(space.folder)).map((space) => ({ id: space.id, label: space.name ?? space.id }));
    list.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) || a.label.localeCompare(b.label));
    return [{ id: "all", label: "All spaces" }, ...list];
  }

  openSpaceFilter() {
    const options = this.spaceOptions();
    const id = openOverlay({ mod: "collie-chat", kind: "popup", frame: "none", width: 240,
      height: Math.min(320, options.length * 32 + 8), at: "pointer", props: { view: "space-filter" } });
    setShared("collie.spaceFilterOverlay", id);
  }

  spaceFilterView(t) {
    const filter = shared("inbox.spaceFilter") ?? this.spaceFilter;
    const current = currentSpaceId();
    return v().id("inbox-space-menu").size_full().overflow_y_scrollbar().p(4).bg(t.popover).text_color(t.foreground)
      .children(this.spaceOptions().map((option) => {
        const selected = option.id === "all" ? filter === "all" : filter !== "all" && option.id === current;
        return h().id(`space-${option.id}`).h(28).px(8).flex_none().gap(6).items_center().rounded(5).cursor_pointer()
          .text_size(TEXT.label).text_color(selected ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
          .on_click((e, cx) => {
            cx.stop_propagation();
            if (option.id === "all") setShared("inbox.spaceFilter", "all");
            else {
              setShared("inbox.spaceFilter", "current");
              run("space.select", { id: option.id });
            }
            closeSpaceFilterOverlay();
            cx.notify();
          })
          .child(selected ? svg("mods/collie-chrome/check.svg").size(12).flex_none() : div().w(12).flex_none())
          .child(div().min_w(0).truncate().child(option.label));
      }));
  }

  queue(t) {
    const tabs = [["all", "All"], ["needs", "Needs you"], ["todo", "Todo"], ["working", "Working"], ["settled", "Settled"]];
    const body = this.listBody();
    const draw = (item) => {
      let child;
      if (item.work) child = this.row(item.work, t);
      else if (item.group) child = this.groupHead(t, item.group);
      else {
        const { page, pages } = item.pagination;
        child = h().id("settled-pages").w_full().h(32).gap(8).items_center().justify_center()
          .child(action("settled-prev", "Previous", page > 0, () => { this.settledPage = page - 1; }, t))
          .child(div().text_size(TEXT.label).text_color(t.dim).child(`${page + 1} / ${pages}`))
          .child(action("settled-next", "Next", page + 1 < pages, () => { this.settledPage = page + 1; }, t));
      }
      return v().w_full().h(item.height).flex_none().child(child);
    };
    return v().id("collie").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .on_click((_e, cx) => { cx.notify(); })
      .child(h().h(46).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .children(tabs.map(([id, label]) => filterAction(`inbox-${id}`, label, this.filter === id, (cx) => this.setFilter(id, cx), t)))
        .child(div().flex_1())
        .child(h().id("inbox-space-filter").h(26).max_w(180).px(8).gap(5).items_center().rounded(RADIUS.control).cursor_pointer()
          .text_size(TEXT.label).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((e, cx) => { cx.stop_propagation(); this.openSpaceFilter(); cx.notify(); })
          .child(div().min_w(0).truncate().child(this.spaceFilterLabel()))
          .child(svg("mods/collie-chrome/chevron-down.svg").size(12).flex_none())))
      .child(v().flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(1)
        .children(body.map(draw))
        .when(!body.length, (el) => el.child(div().p(18).text_center().text_size(12)
          .text_color(this.error ? t.ansi1 : t.dim)
          .child(this.error ?? (this.loading ? "Reading Inbox…" : this.filter === "needs" ? "Nothing needs you." : "Nothing here.")))))
      .when(this.error, (el) => el.child(div().px(12).py(6).text_color(t.ansi1).child(this.error)));
  }

  barRow(t, target) {
    return h().id("collie-thread-bar").h(24).flex_none().pl(EDGE - 6).pr(EDGE).gap(4).items_center()
      .child(h().id("collie-thread-back").h(24).pl(2).pr(8).gap(2).flex_none().items_center().rounded(RADIUS.control).cursor_pointer()
        .text_size(TEXT.label).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((e, cx) => { cx.stop_propagation(); backToInbox(); cx.notify(); })
        .child(svg("mods/collie-chrome/chevron-left.svg").size(14).flex_none())
        .child(copyable("Inbox", { size: TEXT.label, color: t.muted, control: true })))
      .child(div().flex_1())
      .when(Boolean(target?.base_set && target?.base), (el) => el.child(div().id("collie-thread-base").flex_none().max_w(160).truncate().pr(4)
        .text_size(TEXT.label).text_color(t.muted).child(copyable(`→ ${target.base}`, { size: TEXT.label, color: t.muted }))));
  }

  // What the worker says it is doing (collie task status), with the minutes it said are left, as
  // shepherdr's task header: the words give way first, so the time never gets cut off. A waiting
  // item has no running report, so the pending Request or Work reason stands in the same line.
  reportLine(t, stage, target, work) {
    const p = target?.progress;
    const own = ownProgress([target?.terminal]);
    const paused = stage !== "working";
    let text = p?.text ?? (stage === "working" ? own?.msg : null);
    if (!text) {
      text = stage === "needs" ? work.request?.prompt ?? work.why
        : stage === "todo" ? todoReason(work)
        : stage === "settled" ? work.why
        : null;
    }
    if (!text) return null;
    const pct = paused ? pctOf(target) : null;
    const left = paused ? null : shortLeft(minutesLeft(p));
    const end = paused ? (pct != null ? `${pct}%` : null) : (left ? `~${left}` : null);
    return h().id("collie-thread-report").w_full().min_w(0).gap(4).items_center().text_size(TEXT.label)
      .text_color(paused ? t.dim : t.muted)
      .child(div().min_w(0).child(copyable(text, { size: TEXT.label, color: paused ? t.dim : t.muted }).truncate()))
      .when(Boolean(end), (el) => el.child(copyable(`· ${end}`, { size: TEXT.label, color: t.dim })));
  }

  // The item as shepherdr draws a task: its dot (the list's) beside the id and title; under them
  // what its worker is doing. No extra chips or metadata: the dot already says the stage.
  taskBlock(t, { work, target, receipt }) {
    const live = liveRoles(target, terminals());
    const title = taskTitle(work, target);
    const stage = itemStage(work, live);
    const need = stage === "needs" ? attentionReason(work, live) : null;
    const pct = pctOf(target);
    const report = this.reportLine(t, stage, target, work);
    return h().id("collie-thread-task").flex_none().px(EDGE).gap(8).items_start().text_color(t.foreground)
      .child(h().w(16).h(22).flex_none().items_center().justify_center()
        .child(taskDot(stage === "needs" ? (need === "ready" ? "ready" : "needs") : stage, { pct, halo: stage === "needs" && need !== "ready" })))
      .child(v().flex_1().min_w(0).gap(2)
        .child(h().h(22).min_w(0).gap(8).items_center()
          .child(copyable(itemRef(work, target), { size: TEXT.label, color: t.dim, mono: true }))
          .child(div().id("collie-thread-title").flex_1().min_w(0).text_size(TEXT.title).font_medium()
            .child(copyable(title, { size: TEXT.title, color: t.foreground }).w_full().truncate())))
        .child(h().h(16).min_w(0).items_center()
          .child(div().flex_1().min_w(0).when(Boolean(report), (el) => el.child(report)))));
  }

  // Discover task-local roles for the detail tabs; never create or focus a global Herdr tab.
  syncAgents(cx) {
    const target = item()?.target;
    if (!target?.ref || this.agentTermsBusy) return;
    this.agentTermsBusy = true;
    cx.spawn(async (cx) => {
      try {
        const label = target.key ? `${target.key.slug}#${target.key.id}` : null;
        if (!label) {
          this.agentTerms = terminals();
          this.agentTermsBusy = false;
          return;
        }
        const result = await exec("hc", ["ls", "--all", "--label", `herdr.task=${label}`, "--json"]);
        const out = JSON.parse(result.stdout || "{}");
        const listed = Array.isArray(out.terminals) ? out.terminals : [];
        this.agentTerms = await Promise.all(listed.map(async (term) => {
          const detail = await exec("hc", ["get", term.address, "--json"]);
          const full = JSON.parse(detail.stdout || "{}");
          return { ...term, name: full.name ?? term.name, status: term.status ?? full.status ?? null, labels: full.labels ?? null };
        }));
      } catch { this.agentTerms = terminals(); }
      this.agentTermsBusy = false;
      cx.notify();
    });
  }

  receiptTime(receipt) {
    const at = Date.parse(receipt?.received_at ?? receipt?.task?.ready_at ?? "");
    return Number.isFinite(at)
      ? new Date(at).toLocaleString("en-US", {
          month: "2-digit", day: "2-digit", year: "numeric",
          hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true,
        })
      : "";
  }

  openProof(receipt) {
    const proof = receipt?.proof;
    if (!proof?.id) return;
    openViewer({ id: proof.id, title: proof.title ?? proof.id, machine: item()?.target?.machine ?? null });
  }

  receiptRow(t, receipt) {
    const refs = receiptProofRefs(receipt);
    return h().id(`item-receipt-${receipt.id}`).w_full().min_w(0).px(12).py(10).gap(10).items_start()
      .rounded(RADIUS.control).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_mouse_down("left", () => { this.lastControlDownAt = Date.now(); })
      .on_click((e, cx) => { if (!this.acceptsClick(e)) return; cx.stop_propagation(); setShared("tasks.thread.receipt", receipt); cx.notify(); })
      .child(v().flex_1().min_w(0).gap(5)
        .child(h().min_w(0).gap(8).items_center().text_size(TEXT.label)
          .child(copyable(receiptLabel(receipt), { size: TEXT.label, color: t.muted, mono: true, control: true }))
          .child(copyable(this.receiptTime(receipt), { size: TEXT.label, color: t.dim, control: true }))
          .when(Boolean(refs.length), (el) => el.child(copyable("Proof", { size: TEXT.label, color: t.accent, control: true }))))
        .child(div().min_w(0).text_size(14).font_medium().text_color(t.foreground)
          .child(copyable(receiptTitle(receipt), { size: 14, color: t.foreground, control: true })))
        .when(Boolean(receipt.details), (el) => el.child(div().min_w(0).text_size(TEXT.label).text_color(t.muted)
          .child(this.selectableText(`item-receipt-preview-${receipt.id}`, receipt.details)))));
  }

  answerWork(option, cx, message = "") {
    if (this.actionBusy) return;
    const current = actionItem();
    const work = current?.work, target = current?.target, receipt = current?.receipt ?? work?.receipt;
    const requestId = work?.request_id ?? null;
    const taskRef = work?.task_ref ?? target?.ref ?? receipt?.task?.id ?? null;
    const receiptRef = receipt?.id ?? null;
    if (!work || (!requestId && !taskRef)) {
      toast({ title: "Reply failed", body: "This item has no Request or Task reference.", level: "error" });
      return;
    }
    if (option === "accept" && !requestId && !receiptRef) {
      toast({ title: "Accept failed", body: "Accept requires the latest Receipt.", level: "error" });
      return;
    }
    this.actionBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const payload = { turn_id: freshTurnId(option ?? "reply"), ...replyPayload({ work, target, receipt, option, message }) };
        if (!option && !message.trim()) throw new Error("Reply message is empty.");
        await apiClient().reply(payload);
        backToInbox();
        const title = { accept: "Accepted", archive: "Closed", drop: "Dropped", later: "Deferred", rework: "Rework started" }[option] ?? "Reply sent";
        toast({ title, body: ["accept", "archive"].includes(option) ? "Receipt and proof remain available." : "Reply recorded.", level: "success" });
      } catch (error) {
        const name = option ?? "reply";
        toast({ title: `${name[0].toUpperCase()}${name.slice(1)} failed`, body: plainError(error), level: "error" });
      } finally {
        this.actionBusy = false;
        cx.notify();
        if (this.view === "action-menu") closeActionOverlay();
        if (this.view === "accept-confirm") closeAcceptOverlay();
      }
    });
  }

  openReply(work, target, receipt, cx, option = null) {
    replyToAssistant(work, target, receipt, option);
  }

  openAccept(work, target, receipt) {
    setShared("collie.action", { work, target, receipt });
    closeActionOverlay();
    const id = openOverlay({ mod: "collie-chat", kind: "dialog", frame: "none", width: 680, height: 520, props: { view: "accept-confirm", workId: work.id } });
    setShared("collie.acceptOverlay", id);
  }

  acceptConfirmView(t, cx) {
    const { work, target, receipt } = actionItem();
    const refs = receiptProofRefs(receipt);
    return v().id("accept-confirm").size_full().bg(t.popover).p(20).gap(14).text_color(t.foreground)
      .child(v().flex_none().gap(4)
        .child(div().text_size(TEXT.title).font_semibold().child("Review the latest Receipt"))
        .child(div().text_size(TEXT.label).text_color(t.dim).child(work?.id ?? "")))
      .child(v().flex_1().min_h(0).overflow_y_scrollbar().gap(12)
        .child(v().flex_none().gap(5)
          .child(div().text_size(TEXT.label).font_semibold().text_color(t.muted).child("Summary"))
          .child(div().text_size(14).child(receipt?.summary ?? target?.summary ?? "No summary")))
        .child(v().flex_none().gap(5)
          .child(div().text_size(TEXT.label).font_semibold().text_color(t.muted).child("Details"))
          .child(div().text_size(13).child(this.selectableText("accept-receipt-details", receipt?.details ?? target?.details ?? "No details"))))
        .child(v().flex_none().gap(6)
          .child(h().items_center().gap(8)
            .child(div().text_size(TEXT.label).font_semibold().text_color(t.muted).child("Proof"))
            .when(Boolean(receipt?.proof?.id), (el) => el.child(action("accept-open-proof", "Open proof", true, () => this.openProof(receipt), t))))
          .when(Boolean(receipt?.proof?.title), (el) => el.child(div().text_size(13).child(receipt.proof.title)))
          .children(refs.map((ref, index) => div().id(`accept-proof-ref-${index}`).text_size(TEXT.label).text_color(t.muted).child(ref)))
          .when(!refs.length, (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child("No proof refs.")))))
      .child(h().flex_none().gap(8).justify_end()
        .child(action("accept-confirm-cancel", "Cancel", !this.actionBusy, () => closeAcceptOverlay(), t))
        .child(action("accept-confirm-yes", "Accept", !this.actionBusy, (cx) => this.answerWork("accept", cx), t)));
  }

  receiptDetail(t, receipt) {
    const refs = receiptProofRefs(receipt);
    const target = item()?.target;
    return v().id("item-receipt-detail").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(h().h(42).flex_none().px(12).items_center().border_b(1).border_color(t.border)
        .child(action("item-receipt-back", "← Detail", true, (cx) => { setShared("tasks.thread.receipt", null); cx.notify(); }, t)))
      .child(v().flex_1().min_h(0).overflow_y_scrollbar().p(16).gap(16)
        .child(v().flex_none().gap(6)
          .child(div().text_size(18).font_semibold().child(this.selectableText("item-receipt-title", receiptTitle(receipt))))
          .child(h().gap(8).items_center().text_size(TEXT.label)
            .child(div().font_family(ID_FONT).text_color(t.muted).child(receiptLabel(receipt)))
            .child(div().text_color(t.dim).child(this.receiptTime(receipt)))))
        .child(v().flex_none().gap(6)
          .child(div().text_size(TEXT.label).font_semibold().text_color(t.muted).child("Details"))
          .child(div().text_size(13).child(this.selectableText("item-receipt-details", receipt.details ?? ""))))
        .child(v().flex_none().gap(8)
          .child(h().items_center().gap(8)
            .child(div().text_size(TEXT.label).font_semibold().text_color(t.muted).child("Proof"))
            .when(Boolean(receipt.proof?.id), (el) => el.child(action("item-open-proof", "Open proof", true, () => this.openProof(receipt), t))))
          .when(Boolean(receipt.proof?.title), (el) => el.child(div().text_size(13).child(receipt.proof.title)))
          .children(refs.map((ref, index) => {
            const artifact = ref.startsWith("artifact:") ? ref.slice("artifact:".length) : null;
            return h().id(`item-proof-ref-${index}`).min_w(0).px(9).py(6).rounded(6).bg(t.chrome)
              .text_size(TEXT.label).text_color(artifact ? t.accent : t.muted)
              .when(Boolean(artifact), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
                .on_click((e, cx) => { cx.stop_propagation(); openViewer({ id: artifact, title: receipt.proof?.title ?? artifact, machine: target?.machine ?? null }); }))
              .child(div().min_w(0).truncate().child(ref));
          })))
        .when(!refs.length && !receipt.proof?.id, (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child("No proof refs."))));
  }

  originDetail(work) {
    const origin = work?.origin_info;
    if (!origin) return null;
    const at = this.receiptTime({ received_at: origin.received_at });
    const occurrences = origin.occurrences > 1 ? `${origin.occurrences} occurrences` : null;
    return [originLabel(work), origin.title, at, occurrences].filter(Boolean).join(" · ");
  }

  // A selectable view in this Inbox block: remember its settled selection for Cmd+C.
  selectableText(id, text) {
    return TextView.markdown(id, receiptMarkdown(text)).raw_html(false).selectable(true)
      .on_selection_change((selection) => this.noteSelection(selection));
  }

  noteSelection(selection) {
    const text = typeof selection?.text === "string" ? selection.text : "";
    this.selection = text.trim() ? { text } : null;
    if (this.selection) {
      rememberSelection(selection);
      if (this.pressAt) this.pressSelected = true;
    }
  }

  // A TextView under the pointer focuses itself after our root mouse-down handler; take the
  // keyboard back to the Inbox page so Herdr never falls back to the focused terminal pane.
  restoreFocus() {
    if (this.pressRestored) return;
    this.pressRestored = true;
    holdKeys("tasks");
    this.copyFocus?.focus();
  }

  // A click triggers a row/tab/action only on a short press that did not move and did not select.
  acceptsClick(_e) {
    const refused = this.pressSelected || this.pressDragged
      || (this.pressAt && Date.now() - this.pressAt > 400);
    this.pressAt = 0;
    this.pressDragged = false;
    this.pressSelected = false;
    return !refused;
  }

  copySelection(cx) {
    const text = this.selection?.text ?? rememberedSelection() ?? null;
    if (!text) return false;
    cx.write_to_clipboard(text);
    return true;
  }

  detailRow(t, id, label, value) {
    if (value === null || value === undefined || value === "") return null;
    return h().id(`item-detail-${id}`).w_full().min_w(0).gap(12).items_start()
      .child(h().w(88).flex_none().child(copyable(label, { size: TEXT.label, color: t.dim })))
      .child(div().flex_1().min_w(0).text_size(13).text_color(t.foreground)
        .child(this.selectableText(`item-detail-text-${id}`, value)));
  }

  threadTabs(t, segs, shown, onPick) {
    return h().id("collie-thread-mode").flex_none().gap(3).items_center()
      .children(segs.map(([key, label, opts]) => {
        const active = shown === key, disabled = Boolean(opts?.disabled);
        return h().id(`collie-thread-tab-${key}`).h(26).px(8).gap(6).rounded(RADIUS.control).items_center().flex_none()
          .border(1).border_color(active ? t.border : t.chrome).bg(active ? t.raised : t.chrome)
          .text_color(disabled ? t.dim : active ? t.foreground : t.muted)
          .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
            .on_mouse_down("left", () => { this.lastControlDownAt = Date.now(); })
            .on_click((e, cx) => { if (!this.acceptsClick(e)) return; cx.stop_propagation(); onPick(key, e, cx); }))
          .child(copyable(label, { size: TEXT.body, color: disabled ? t.dim : active ? t.foreground : t.muted, control: true }));
      }));
  }

  deliveryTimeline(t) {
    const list = shared("tasks.thread.receipts")?.list;
    if (!Array.isArray(list) || !list.length) return null;
    return v().id("item-delivery-history").flex_none().gap(6)
      .child(copyable("Delivery history", { size: TEXT.label, color: t.muted }))
      .children(list.map((receipt) => h().id(`item-timeline-${receipt.id}`).w_full().min_w(0).gap(8).items_start()
        .rounded(RADIUS.control).px(8).py(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_mouse_down("left", () => { this.lastControlDownAt = Date.now(); })
        .on_click((e, cx) => { if (!this.acceptsClick(e)) return; cx.stop_propagation(); setShared("tasks.thread.receipt", receipt); selectPage(RECEIPTS); })
        .child(copyable(receiptLabel(receipt), { size: TEXT.label, color: t.muted, mono: true, control: true }))
        .child(copyable(this.receiptTime(receipt), { size: TEXT.label, color: t.dim, control: true }))
        .child(div().flex_1().min_w(0).text_size(13).text_color(t.foreground).child(copyable(receiptTitle(receipt), { size: 13, color: t.foreground, control: true }).w_full().truncate()))
        .when(Boolean(receiptProofRefs(receipt).length || receipt.proof?.id), (el) => el.child(copyable("Proof", { size: TEXT.label, color: t.accent, control: true })))));
  }

  detailView(t) {
    const currentItem = item();
    const work = currentItem?.work ?? {};
    const target = currentItem?.target ?? null;
    const live = liveRoles(target, terminals());
    const stage = itemStage(work, live);
    const created = work.request?.created_at
      ?? (Number.isFinite(work.task?.created_at) ? new Date(work.task.created_at).toISOString() : null);
    // A timestamp in the machine's timezone: 12/08/2026, 08:33:43 PM.
    const createdLocal = created
      ? new Date(created).toLocaleString("en-US", {
          month: "2-digit", day: "2-digit", year: "numeric",
          hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true,
        })
      : null;
    const rows = [
      ["request", "Request", work.request_id],
      ["task", "Task", work.task_ref ? itemRef(work, target) : null],
      ["status", "Status", workLabel(work, live)],
      ["description", "Description", target?.title ?? work.title ?? work.why],
      ["origin", "Origin", this.originDetail(work)],
      ["waiting", "Waiting", stage === "todo" ? todoReason(work) : null],
      ["dependencies", "Depends on", target?.depends_on?.length ? target.depends_on.join(", ") : null],
      ["space", "SpaceID", work.space],
      ["playbook", "Playbook", target?.playbook ?? work.playbook?.name ?? work.playbook?.id ?? work.playbook],
      ["branch", "Branch", target?.branch],
      ["base", "Base", target?.base],
      ["worktree", "Worktree", target?.worktree],
      ["created", "Created", this.receiptTime({ received_at: created })],
    ];
    return v().id("item-detail").size_full().min_h(0).bg(t.background).text_color(t.foreground).child(
      v().flex_1().min_h(0).overflow_y_scrollbar().p(16).gap(18)
        .child(v().flex_none().gap(10).children(rows.map((row) => this.detailRow(t, ...row)).filter(Boolean)))
        .children([this.deliveryTimeline(t)].filter(Boolean))
    );
  }

  receiptsView(t) {
    const current = shared("tasks.thread.receipts");
    const list = Array.isArray(current?.list) ? current.list : [];
    const selected = shared("tasks.thread.receipt");
    const receipt = selected ? (list.find((r) => r.id === selected.id) ?? selected) : null;
    if (receipt) return this.receiptDetail(t, receipt);
    return v().id("item-receipts").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(v().flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2)
        .children(list.map((r) => this.receiptRow(t, r)))
        .when(!list.length, (el) => el.child(v().flex_1().items_center().justify_center().p(24).gap(6)
          .child(div().text_size(TEXT.title).text_color(t.muted).child("No delivery yet"))
          .child(div().text_size(TEXT.label).text_color(t.dim).child("A Receipt appears when this Task is ready.")))));
  }

  head(t, cx) {
    const cur = item();
    const root = v().id("collie-thread-head").size_full().min_h(0).bg(t.background).text_color(t.foreground);
    // An item opened in another Space is not this Space's: the list is what this Space shows.
    if (staleItem()) {
      cx.timer.after(0, () => leaveStaleItem());
      return root;
    }
    const work = cur?.work ?? null;
    if (!work) {
      return root.items_center().justify_center().px(18).text_size(TEXT.label).text_color(t.dim)
        .child("Pick an item from Inbox.");
    }
    const target = cur?.target ?? null, receipt = cur?.receipt ?? null;
    // A item just opened: load its Receipts now, even if its Task record is gone.
    const receiptRef = target?.ref ?? work.task_ref;
    if (receiptRef && this.receiptsKey !== receiptsKeyOf({ ...target, ref: receiptRef })) {
      cx.timer.after(0, (cx) => { this.pollReceipts(cx); cx.notify(); });
    }
    const live = isLive(target?.terminal);
    const helpers = taskAgents(target, this.agentTerms?.length ? this.agentTerms : terminals());
    const selected = shared("collie.item.agent") ?? null;
    const active = find(layout(), BODY)?.active ?? DETAIL;
    // Only a terminal that is really gone takes the page back; an agent the tree has not listed
    // yet is not an ended one.
    const selectedEnded = Boolean(selected) && !isLive(selected);
    if (active === TERM && (selectedEnded || (!selected && !live))) cx.timer.after(0, () => showDetail());
    const shown = active === RECEIPTS ? "receipts" : active === DETAIL ? "detail" : selected ? `agent:${selected}` : "terminal";
    const segs = [
      ["detail", "Detail", {}],
      ["receipts", this.receiptsLabel(), {}],
      ["terminal", roleName("driver"), { disabled: !live }],
      // An agent the service still lists whose terminal is gone cannot be opened: its tab is off,
      // like the Driver's, and its history stays in Detail.
      ...helpers.map((agent) => [`agent:${agent.address}`, roleTabName(agent, helpers), { disabled: !isLive(agent.address) }]),
    ];
    return root.child(v().id("collie-thread-head-rows").size_full().pt(8).pb(12).gap(12).border_b(1).border_color(t.border)
      .child(v().flex_none().gap(8)
        .child(this.barRow(t, target))
        .child(this.taskBlock(t, { work, target, receipt })))
      .child(h().id("collie-thread-views").flex_none().px(EDGE).overflow_x_scroll()
        .child(this.threadTabs(t, segs, shown, (pick, _e, cx) => {
          if (pick === "detail") showDetail();
          else if (pick === "receipts") {
            setShared("collie.item.agent", null);
            selectPage(RECEIPTS);
          } else if (pick === "terminal") cx.spawn(async (cx) => { await showTerminal(cx); cx.notify(); });
          else {
            const agent = helpers.find((item) => `agent:${item.address}` === pick);
            if (agent && isLive(agent.address)) cx.spawn(async (cx) => { await showTerminal(cx, agent, roleTabName(agent, helpers)); cx.notify(); });
          }
        }))));
  }

  render(cx) {
    renderingView = this;
    const wantFocus = shared(FOCUS_KEY);
    const targetView = wantFocus?.view === "auto"
      ? (find(layout(), "collie")?.active === ITEM ? "head" : "queue")
      : wantFocus?.view;
    if (targetView === this.view && wantFocus?.at !== this.focusSeenAt) {
      this.focusSeenAt = wantFocus.at;
      holdKeys("tasks");
      cx.timer.after(0, () => this.copyFocus?.focus());
    }
    const t = theme();
    let root;
    if (this.view === "head") root = this.head(t, cx);
    else if (this.view === "receipts-panel") root = this.receiptsPanelView(t);
    else if (this.view === "detail") root = this.detailView(t);
    else if (this.view === "receipts") root = this.receiptsView(t, cx);
    else if (this.view === "action-menu") root = this.actionMenuView(t);
    else if (this.view === "space-filter") root = this.spaceFilterView(t);
    else if (this.view === "accept-confirm") root = this.acceptConfirmView(t, cx);
    else root = this.queue(t);
    return root
      .track_focus(this.copyFocus)
      .on_mouse_down("left", (e, cx) => {
        holdKeys("tasks");
        this.pressOnControl = Date.now() - (this.lastControlDownAt ?? 0) < 80;
        this.selection = null;
        this.pressAt = Date.now();
        this.pressPos = e?.position ?? null;
        this.pressDragged = false;
        this.pressSelected = false;
        this.pressReleased = false;
        this.pressRestored = false;
        cx.timer.after(0, () => { if (!this.pressReleased) this.restoreFocus(); });
        const wasArmed = this.selectArmed;
        this.selectArmed = false;
        setSelectArmed(false);
        const id = ++this.pressId;
        if (this.pressOnControl) cx.timer.after(400, (cx) => {
          if (id !== this.pressId || !this.pressAt || this.pressReleased || this.pressDragged) return;
          this.selectArmed = true;
          setSelectArmed(true);
          cx.notify();
        });
        if (wasArmed) cx.notify();
      })
      .on_window_mouse_up("left", () => {
        if (this.pressReleased) return;
        this.pressReleased = true;
        this.restoreFocus();
      })
      .on_window_mouse_move((e) => {
        if (!this.pressAt || this.pressDragged || e?.pressed_button !== "left") return;
        const a = this.pressPos, b = e.position;
        if (!a || !b) return;
        const dx = b.x - a.x, dy = b.y - a.y;
        if (dx * dx + dy * dy > 64) this.pressDragged = true;
      })
      .on_key_down((e, cx) => {
        if (e.keystroke !== "cmd-c" && !(e.modifiers?.platform && e.key?.toLowerCase() === "c")) return;
        if (this.copySelection(cx)) cx.stop_propagation();
      });
  }
}

export default guardView(Inbox, "collie-chat");
