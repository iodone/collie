// One Inbox workbench: canonical Task and Request refs, live roles, and settled history.
// All rows come from the service's Task + pending Request projection.
// A ticket opens on Detail, with Terminal and task-local Role / Agent views.
import { View, div, svg } from "gpui-kit";
import { TextView } from "gpui-base";
import {
  appHome, closeOverlay, exec, focused, home, layout, openOverlay, panes, props, readTextFile, run,
  setShared, shared, spaces, terminals, theme, writeTextFile, checking,
} from "herdr";
import {
  STAGE_WORD, taskTarget, taskAgents, liveRoles, attentionReason, workLabel, workSuggestions, replySuggestion, replyAction,
  ticketGroup, ticketRef, ticketStage, taskTitle, todoReason, originLabel, filterBySpace,
} from "./lib/inbox-queue.js";
import { projectWork } from "./core/inbox-projection.js";
import { isWorktreePath } from "./core/paths.js";
import { ownProgress, taskDot } from "./lib/ticket-dot.js";
import { roleName, taskRefFromName } from "./core/role-names.js";
import { coordinatorChatTarget } from "./core/spaces.js";
import { openViewer } from "./lib/artview.js";
import { receiptMarkdown, receiptLabel, receiptTitle, receiptProofRefs } from "./core/task-receipts.js";
import { RADIUS, TEXT, plainError, segmented, toast } from "./lib/ui.js";

const v = () => div().flex().flex_col();
const h = () => div().flex().flex_row();
const COLLIE_CLI = () => `${appHome()}/bin/collie`;
const taskExec = (args) => exec(COLLIE_CLI(), ["task", ...args]);
/** One herdr-app command, with its JSON answer. */
async function appDo(name, args) {
  const r = await exec("herdr-app", ["do", name, ...Object.entries(args).flatMap(([k, v]) => [`--${k}`, typeof v === "string" ? v : JSON.stringify(v)])]);
  let out = {};
  try { out = JSON.parse(r.stdout || "{}"); } catch { /* an empty answer */ }
  if (r.code !== 0 || out.error) throw new Error(out.error || String(r.stderr ?? "").trim() || `${name} failed`);
  return out;
}
const RECEIPTS_CLI = () => (globalThis.process?.env?.COLLIE_RECEIPTS_CLI) ?? `${appHome()}/bin/collie-receipts`;
const INBOX_CLI = () => (globalThis.process?.env?.COLLIE_INBOX_CLI) ?? `${appHome()}/bin/collie-inbox`;
const notificationsPath = () => `${home()}/.local/state/collie/notifications`;
const ticket = () => shared("collie.ticket") ?? null;
const actionTicket = () => shared("collie.action") ?? ticket() ?? {};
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

// The ticket page: collie's task view nodes (the same ids in layouts/collie.json).
const STACK = "collie", LIST = "collie-list", TICKET = "collie-ticket";
const HEAD = "collie-ticket-head", BODY = "collie-ticket-body";
const TERM = "collie-ticket-term", DETAIL = "collie-ticket-detail", RECEIPTS = "collie-ticket-receipts";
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

// The % done a working ticket shows: its agent's own report first (as the agent reports), else collie-task's.
function pctOf(target) {
  const own = ownProgress([target?.terminal]);
  const done = target?.progress?.done;
  return typeof own?.pct === "number" ? own.pct : typeof done === "number" ? done : null;
}

// Minutes the agent said are left (collie-task status), counted down while it works.
function minutesLeft(progress) {
  if (typeof progress?.left !== "number") return null;
  const left = Math.max(0, progress.left - ((progress.paused_at ?? Date.now()) - (progress.at ?? Date.now())));
  return left < 60000 ? 0 : Math.ceil(left / 60000);
}

const shortLeft = (minutes) => minutes == null ? null : minutes < 1 ? "<1m" : minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
const selectableText = (id, text) => TextView.markdown(id, receiptMarkdown(text)).raw_html(false).selectable(true);

function copyTaskTitle(title, cx) {
  cx.write_to_clipboard(String(title));
  toast({ title: "Task name copied", body: String(title), level: "success" });
}

const roleTabName = (agent, agents) => {
  const base = roleName(agent.role ?? "driver", agent.task ?? taskRefFromName(agent.name));
  const same = agents.filter((item) => item.role === agent.role);
  return same.length <= 1 ? base : `${base} ${same.findIndex((item) => item.address === agent.address) + 1}`;
};

function agentHistoryLog(agent) {
  if (agent?.log?.path && agent.log.kind) return agent.log;
  try {
    const saved = JSON.parse(agent?.labels?.["herdr.resume"] ?? "null");
    return saved?.log && saved?.kind ? { path: saved.log, kind: saved.kind } : null;
  } catch { return null; }
}

const stageOf = (work, target) => ticketStage(work, liveRoles(target, terminals()));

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

function selectPage(child) {
  run("layout.select", { stack: "panel-body", child: STACK });
  run("layout.select", { stack: STACK, child: TICKET });
  if (child) run("layout.select", { stack: BODY, child });
  run("layout.show", { id: "panel" });
}

function backToInbox() {
  run("layout.select", { stack: STACK, child: LIST });
}

// One layout block shows the selected driver or Role agent, including read-only history.
// Writes are optimistic-concurrency checked so a concurrent layout edit is never overwritten.
async function pointContent(content, cx) {
  const path = `${appHome()}/layouts/${shared("layout")}.json`;
  for (let i = 0; ; i++) {
    const text = await readTextFile(path);
    const tree = JSON.parse(text ?? "null"), body = find(tree, BODY);
    if (!body) throw new Error("This layout has no ticket terminal.");
    const node = { id: TERM, type: "block", content };
    const at = body.children.findIndex((child) => child.id === TERM);
    if (at < 0) body.children.push(node); else body.children[at] = node;
    try { await writeTextFile(path, JSON.stringify(tree, null, 2), text); break; }
    catch (e) { if (i >= 2) throw e; }
  }
  const loaded = () => JSON.stringify(find(layout(), TERM)?.content) === JSON.stringify(content);
  for (let i = 0; i < 30 && !loaded(); i++) {
    await new Promise((done) => cx.timer.after(100, () => done()));
  }
  if (!loaded()) throw new Error("Herdr didn't load the selected agent.");
}

async function showTerminal(cx, agent = null, name = "Terminal") {
  const address = agent?.address ?? ticket()?.target?.terminal ?? null;
  const finished = agent?.state === "finished";
  if (!address || (!finished && !isLive(address))) return;
  try {
    const content = finished
      ? { mod: "collie-chat", props: { terminal: address, thread: true, title: name, log: agentHistoryLog(agent) } }
      : { terminal: address };
    if (finished && !content.props.log) throw new Error("This terminal has no readable session history.");
    setShared("collie.ticket.agent", agent?.address ?? null);
    if (JSON.stringify(find(layout(), TERM)?.content) !== JSON.stringify(content)) await pointContent(content, cx);
    selectPage(TERM);
    if (!finished) run("pane.focus", { terminal: address });
  } catch (e) {
    toast({ title: "Agent view didn't open", body: plainError(e), level: "error" });
  }
}

function showDetail() {
  setShared("collie.ticket.agent", null);
  selectPage(DETAIL);
}

// A ticket always opens on Detail; Terminal and Role views are explicit choices.
function openTicket(work, target, receipt, _cx, showReceipt = false) {
  setShared("collie.ticket", { work, target, receipt, at: Date.now() });
  setShared("collie.ticket.agent", null);
  setShared("tasks.thread.receipt", showReceipt ? receipt : null);
  setShared("tasks.thread", threadOf(target, work));
  if (!work.task_ref) setShared("tasks.thread.receipts", null);
  else if (!target?.ref) setShared("tasks.thread.receipts", {
    ref: work.task_ref,
    machine: target?.machine ?? null,
    list: receipt ? [receipt] : [],
  });
  selectPage(showReceipt ? RECEIPTS : DETAIL);
}

async function loadInbox() {
  const result = await exec(INBOX_CLI(), []);
  if (result.code !== 0) throw new Error(result.stderr || "Collie service could not load the Inbox");
  return JSON.parse(result.stdout || "{}");
}

async function navigation(works, groups) {
  const linked = works.filter((work) => work.task_ref);
  const entries = await Promise.all(linked.map(async (work) => {
    const receipt = work.receipt ?? null;
    let target = taskTarget(work, groups);
    if (target && (!target.start || !target.worktree)) {
      try {
        const shown = await taskExec(["show", target.ref, "--folder", target.folder, "--json"]);
        if (shown.code === 0) {
          const detail = JSON.parse(shown.stdout);
          target = taskTarget(work, groups, detail);
        }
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
  const stage = ticketStage(work, live);
  const need = attentionReason(work, live);
  const color = stateColor(t, stage, need);
  return h().flex_none().h(16).px(5).items_center().rounded(4).bg(color + "1f")
    .text_size(11).font_medium().text_color(color).child(workLabel(work, live));
}

// The person's actions are Accept / Reply / Archive. Reply focuses Coordinator and fills a draft
// with the current Task, expected action and references; it never sends automatically.
function coordinatorChat(spaceId = null) {
  const all = spaces();
  // A Space id may carry a machine prefix in the window and none in the service's facts; both
  // name the same Space, so they are compared by their last segment.
  const bare = (id) => String(id ?? "").split("/").pop();
  const wanted = bare(spaceId);
  // Reply answers the Ticket's own Space. It never falls back to the focused one: that is how a
  // Ticket with no Space ended up replying through another Space's Coordinator.
  const space = wanted === "" ? null : all.find((item) => bare(item.id) === wanted) ?? null;
  return coordinatorChatTarget(space, terminals(), panes(), shared("coordinator.slots") ?? {});
}

// Reply drafts use the chat pane's native fill request; no text is sent automatically.
function replyContext(work, target, receipt, message, turnId) {
  const live = liveRoles(target, terminals());
  const refs = [
    work.task_ref ? `当前 Task：${ticketRef(work, target)}` : null,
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

async function replyToCoordinator(work, target, receipt, cx = null) {
  if (!work?.space) {
    // Without a Space there is no Coordinator to answer through, and guessing one is how a reply
    // reached the wrong Space. Say what is missing instead.
    toast({
      title: "这条 Ticket 没有 Space",
      body: `${work?.task_ref ?? work?.request_id ?? work?.id ?? "它"} 没有 Space 归属，Reply 找不到它的 Coordinator。`,
      level: "error",
    });
    return false;
  }
  let chat = coordinatorChat(work.space);
  if (!chat?.tab) {
    toast({ title: "这个 Space 没有 Coordinator", body: `${work.space} 里没有 Coordinator 终端。`, level: "error" });
    return false;
  }
  // Show the Space and the Coordinator's tab: nobody has to switch by hand before replying.
  const owner = spaces().find((item) => item.tabs.some((tab) => tab.id === chat.tab)) ?? null;
  if (owner && !owner.active) run("space.select", { id: owner.id });
  run("tab.select", { id: chat.tab });
  // Herdr materialises a tab's panes when the tab is shown, so the Coordinator's chat pane is not
  // in panes() until then. Wait for it: it is the chat the person already has, and nothing is created.
  for (let attempt = 0; attempt < 40 && !chat?.pane && cx; attempt += 1) {
    await new Promise((resolve) => cx.timer.after(150, () => resolve()));
    chat = coordinatorChat(work.space);
  }

  const live = liveRoles(target, terminals());
  const turnId = freshTurnId("reply");
  const message = replySuggestion(work, live);
  const text = replyContext(work, target, receipt, message, turnId);

  if (!chat?.pane && chat?.terminal && cx) {
    // The Coordinator is in Terminal mode: its chat pane is closed and herdr.chat is cleared. Put
    // the chat back the way the pane header's Chat switch does, so Reply lands in the same chat.
    const own = panes().find((p) => p.terminal === chat.terminal);
    if (own) {
      try {
        run("pane.focus", { pane: own.pane });
        const opened = await appDo("pane.split", { direction: "right", pane: own.pane, mod: "collie-chat", props: { terminal: chat.terminal } });
        for (let attempt = 0; attempt < 40 && !panes().some((p) => p.pane === opened.pane); attempt += 1) {
          await new Promise((resolve) => cx.timer.after(50, () => resolve()));
        }
        await exec("hc", ["label", chat.terminal, `herdr.chat=${opened.pane}`]);
        await appDo("terminal.park", { terminal: chat.terminal });
        chat = coordinatorChat(work.space);
      } catch (error) {
        toast({ title: "Chat 没有打开", body: String(error?.message ?? error), level: "error" });
        return false;
      }
    }
  }

  if (chat.pane) {
    // A Coordinator with a chat pane takes the draft itself; nothing is sent.
    run("pane.focus", { pane: chat.pane });
    setShared("collie-chat.request", {
      pane: chat.pane, at: Date.now(), kind: "prefill",
      text,
      reply: {
        space: work.space, request_id: work.request_id ?? null,
        task_ref: work.task_ref ?? target?.ref ?? null, receipt_ref: receipt?.id ?? null,
        turn_id: turnId,
      },
    });
  } else if (chat.terminal) {
    // The chat pane never appeared after the tab was shown: jump to the Coordinator's terminal and
    // leave the draft on the clipboard, unsent. Nothing is created.
    run("pane.focus", { terminal: chat.terminal });
    cx?.write_to_clipboard?.(text);
    toast({ title: "已跳到 Coordinator 终端", body: "它的 chat pane 没有加载；回复内容在剪贴板，粘贴后回车发送。", level: "warning" });
  } else {
    toast({ title: "Coordinator 没有可聚焦的 pane", body: "它的 tab 里既没有 chat pane 也没有终端。", level: "error" });
    return false;
  }
  closeActionOverlay();
  return true;
}

function action(id, label, enabled, onClick, t) {
  return h().id(id).h(26).px(9).flex_none().items_center().justify_center().rounded(6)
    .text_size(12).text_color(enabled ? t.foreground : t.dim).border_1().border_color(t.border)
    .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); }))
    .child(label);
}

export default class Inbox extends View {

  init(_props, cx) {
    this.view = _props?.view ?? props()?.view ?? "queue";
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
      cx.timer.every(250, (cx) => {
        const space = currentSpaceId();
        const filter = shared("inbox.spaceFilter") ?? this.spaceFilter;
        if (space === this.seenSpace && filter === this.seenFilter) return;
        this.seenSpace = space;
        this.seenFilter = filter;
        this.restage();
        this.renderSig = null;
        cx.notify();
        this.refresh(cx);
      });
    } else if (this.view === "head") {
      // The header keeps the live terminal and the shown ticket's Receipts current.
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
        const result = await exec("sh", ["-c", 'for f in "$1"/*.json "$1"/*.json.processing; do [ -f "$f" ] || continue; case "$f" in *.json.processing) printf "%s\\n" "$f" ;; *) mv "$f" "$f.processing" && printf "%s\\n" "$f.processing" ;; esac; done', "collie-notifications", notificationsPath()]);
        for (const path of result.stdout.split("\n").filter(Boolean)) {
          try {
            const note = JSON.parse(await readTextFile(path));
            toast({ title: note.title ?? "New ticket", body: note.body ?? "", level: "info", timeout: 8000, action: { name: "collie", args: {} } });
          } catch { /* Skip malformed notification data without blocking the others. */ }
          finally {
            await exec("rm", ["-f", path]).catch(() => {});
          }
        }
      } catch { /* No pending notifications. */ }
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
        const snapshot = await loadInbox();
        this.works = projectWork(snapshot);
        const links = await navigation(this.works, snapshot.task_groups ?? []);
        this.targets = new Map([...links].map(([id, value]) => [id, value.target]));
        this.receipts = new Map([...links].map(([id, value]) => [id, value.receipt]));
        const visible = this.restage();
        this.error = null;
        const signature = JSON.stringify([this.works, [...this.targets], [...this.receipts], visible.map((work) => work.id)]);
        const clock = JSON.stringify(this.staged.map((work) => {
          const target = this.targets.get(work.id);
          const left = work.stage === "working" ? shortLeft(minutesLeft(target?.progress)) : null;
          return [work.id, left];
        }));
        shouldNotify = signature !== this.renderSig || clock !== this.clockSig;
        this.renderSig = signature;
        this.clockSig = clock;
        // The open ticket follows its Work and Task only when their data changes.
        const open = ticket();
        if (open?.work?.id) {
          const work = this.works.find((item) => item.id === open.work.id);
          if (work) {
            const target = this.targets.get(work.id);
            setSharedIfChanged("collie.ticket", { work, target, receipt: this.receipts.get(work.id), at: open.at ?? Date.now() });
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

  // The projection holds every Space, so which rows a Space or a filter shows is a re-filter of
  // what we already have. A Space switch must not wait for the next snapshot: this is instant,
  // and refresh() follows with the fresh one.
  restage() {
    const visible = filterBySpace(this.works, shared("inbox.spaceFilter") ?? this.spaceFilter, currentSpaceId());
    this.staged = visible.map((work) => ({
      ...work, stage: stageOf(work, this.targets.get(work.id)),
    }));
    this.rows = this.rowsFor();
    this.groups = ticketGroup(this.staged);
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
        const snapshot = await loadInbox();
        this.works = projectWork(snapshot);
        const links = await navigation(this.works, snapshot.task_groups ?? []);
        this.targets = new Map([...links].map(([id, value]) => [id, value.target]));
        this.receipts = new Map([...links].map(([id, value]) => [id, value.receipt]));
        this.panel = { list: snapshot.receipts ?? [], loading: false, error: null };
      } catch (error) {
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
      .on_click((e, cx) => {
        cx.stop_propagation();
        const work = this.works.find((item) => item.task_ref === receipt.task?.id);
        if (work) openTicket(work, this.targets.get(work.id), receipt, cx, true);
      })
      .child(v().flex_1().min_w(0).gap(4)
        .child(h().min_w(0).gap(8).items_center().text_size(TEXT.label)
          .child(div().flex_none().font_family(ID_FONT).text_color(t.muted).child(receiptLabel(receipt)))
          .child(div().flex_none().text_color(t.dim).child(this.receiptTime(receipt)))
          .when(Boolean(receiptProofRefs(receipt).length), (el) => el.child(div().text_color(t.accent).child("Proof"))))
        .child(div().min_w(0).truncate().text_size(13).font_medium().child(receiptTitle(receipt)))
        .child(div().min_w(0).truncate().text_size(TEXT.label).text_color(t.muted).child(receipt.task?.id ?? "")));
  }

  receiptsPanelView(t) {
    const p = this.panel ?? { list: [], loading: true, error: null };
    return v().id("receipts-panel").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .child(v().flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2)
        .children((p.list ?? []).map((r) => this.receiptPanelRow(t, r)))
        .when(p.loading, (el) => el.child(div().p(18).text_center().text_color(t.dim).child("Looking for receipts…")))
        .when(p.error, (el) => el.child(div().p(18).text_color(t.ansi1).child(p.error)))
        .when(!p.loading && !p.error && !(p.list ?? []).length, (el) => el.child(v().items_center().justify_center().p(24).gap(6)
          .child(div().text_size(TEXT.title).text_color(t.muted).child("No receipts yet"))
          .child(div().text_size(TEXT.label).text_color(t.dim).child("Task delivery records appear here after ready.")))));
  }

  // The shown ticket's durable Receipts; no terminal logs or helper output are inferred.
  pollReceipts(cx) {
    if (this.view !== "head") return;
    const current = ticket();
    const target = current?.target;
    const ref = target?.ref ?? current?.work?.task_ref;
    if (!ref) return;
    const key = receiptsKeyOf({ ...target, ref });
    if (this.receiptsBusy || (this.receiptsKey === key && Date.now() - this.receiptsAt < RECEIPTS_EVERY)) return;
    this.receiptsBusy = true;
    cx.spawn(async (cx) => {
      try {
        const result = await exec(RECEIPTS_CLI(), ["list", "--task", ref, "--json"]);
        const out = result.code === 0 ? JSON.parse(result.stdout || "{}") : {};
        const list = out.receipts ?? [];
        const value = { ref, machine: target?.machine ?? null, list };
        const active = ticket();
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
    const { work, target, receipt } = actionTicket();
    const suggestions = workSuggestions(work, liveRoles(target, terminals()));
    return v().id("inbox-action-menu").size_full().p(4).bg(t.popover).text_color(t.foreground)
      .children(suggestions.map((suggestion, index) => {
        const onClick = (cx) => {
          if (suggestion.option === "accept") this.openAccept(work, target, receipt);
          else if (suggestion.option === "reply") this.openReply(work, target, receipt, cx);
          else this.answerWork(suggestion.option, cx, suggestion.message ?? "");
        };
        return this.menuItem(`inbox-${suggestion.option}-${work.id}-${index}`, suggestion.label, onClick, t);
      }));
  }

  openActionMenu(work, target, receipt) {
    setShared("collie.action", { work, target, receipt });
    const count = workSuggestions(work, liveRoles(target, terminals())).length;
    const id = openOverlay({ mod: "collie-inbox", kind: "popup", frame: "none", width: 150, height: count * 32 + 8, at: "pointer", props: { view: "action-menu", workId: work.id } });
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
    const stage = ticketStage(work, live);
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
      .on_click((e, cx) => { cx.stop_propagation(); openTicket(work, target, receipt, cx); })
      .child(v().w(14).flex_none().self_start().gap(2)
        .child(h().w(14).h(20).items_center().justify_center()
          .child(taskDot(stage === "needs" ? (need === "ready" ? "ready" : "needs") : stage, { pct, halo: stage === "needs" && need !== "ready" })))
        .when(Boolean(left), (el) => el.child(h().w(14).h(16).items_center().justify_center().whitespace_nowrap()
          .font_family(ID_FONT).text_size(11).font_semibold().text_color(t.ansi3).child(left))))
      .child(v().flex_1().min_w(0).gap(2)
        .child(h().h(20).min_w(0).items_center()
          .child(div().flex_1().min_w(0).truncate().text_color(stage === "settled" ? t.muted : t.foreground).child(title)))
        .child(h().h(18).min_w(0).gap(6).items_center().text_size(12)
          .child(div().flex_none().font_family(ID_FONT).text_size(11).text_color(t.dim).child(ticketRef(work, target)))
          .child(stateChip(t, work, target))
          .when(Boolean(target?.playbook), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(target.playbook)))
          .when(Boolean(origin), (el) => el.child(div().flex_none().text_color(t.dim).child(`${origin}${occurrences}`)))
          .when(Boolean(reason), (el) => el.child(div().id(`inbox-reason-${work.id}`).h(18).flex_shrink_1().min_w(0).overflow_hidden()
            .text_color(t.muted).child(selectableText(`inbox-reason-text-${work.id}`, reason))))))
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
        .child(div().min_w(0).truncate().when(top, (el) => el.text_size(TEXT.body).font_semibold().text_color(t.foreground))
          .when(!top, (el) => el.font_medium().text_color(t.muted)).child(label))
        .when(count > 0, (el) => el.child(div().flex_none().text_color(t.dim).child(String(count)))));
  }

  // Render a bounded Settled history; large Markdown rows otherwise exceed the render budget.
  listBody() {
    const ticketRow = (work) => ({ key: `ticket:${work.id}`, height: 56, work });
    const settledRows = (rows) => {
      const pages = Math.max(1, Math.ceil(rows.length / 8));
      const page = Math.min(this.settledPage, pages - 1);
      const visible = rows.slice(page * 8, page * 8 + 8);
      const out = visible.map(ticketRow);
      if (pages > 1) out.push({ key: `pages:settled:${page}`, height: 32, pagination: { page, pages } });
      return out;
    };
    if (this.filter !== "all") return this.filter === "settled" ? settledRows(this.rows) : this.rows.map(ticketRow);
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
      if (!shut) body.push(...rows.map(ticketRow));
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
    const id = openOverlay({ mod: "collie-inbox", kind: "popup", frame: "none", width: 240,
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
          .child(this.error ?? (this.loading ? "Reading work…" : this.filter === "needs" ? "Nothing needs you." : "Nothing here.")))))
      .when(this.error, (el) => el.child(div().px(12).py(6).text_color(t.ansi1).child(this.error)));
  }

  barRow(t, target) {
    return h().id("collie-thread-bar").h(24).flex_none().pl(EDGE - 6).pr(EDGE).gap(4).items_center()
      .child(h().id("collie-thread-back").h(24).pl(2).pr(8).gap(2).flex_none().items_center().rounded(RADIUS.control).cursor_pointer()
        .text_size(TEXT.label).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((e, cx) => { cx.stop_propagation(); backToInbox(); cx.notify(); })
        .child(svg("mods/collie-chrome/chevron-left.svg").size(14).flex_none())
        .child("Inbox"))
      .child(div().flex_1())
      .when(Boolean(target?.base_set && target?.base), (el) => el.child(div().id("collie-thread-base").flex_none().max_w(160).truncate().pr(4)
        .text_size(TEXT.label).text_color(t.muted).child(`→ ${target.base}`)));
  }

  // What the worker says it is doing (collie-task status), with the minutes it said are left, as
  // shepherdr's task header: the words give way first, so the time never gets cut off. A waiting
  // ticket has no running report, so the pending Request or Work reason stands in the same line.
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
      .child(div().min_w(0).truncate().child(text))
      .when(Boolean(end), (el) => el.child(div().flex_none().text_color(t.dim).child(`· ${end}`)));
  }

  // The ticket as shepherdr draws a task: its dot (the list's) beside the id and title; under them
  // what its worker is doing. No extra chips or metadata: the dot already says the stage.
  taskBlock(t, { work, target, receipt }) {
    const live = liveRoles(target, terminals());
    const title = taskTitle(work, target);
    const stage = ticketStage(work, live);
    const need = stage === "needs" ? attentionReason(work, live) : null;
    const pct = pctOf(target);
    const report = this.reportLine(t, stage, target, work);
    return h().id("collie-thread-task").flex_none().px(EDGE).gap(8).items_start().text_color(t.foreground)
      .child(h().w(16).h(22).flex_none().items_center().justify_center()
        .child(taskDot(stage === "needs" ? (need === "ready" ? "ready" : "needs") : stage, { pct, halo: stage === "needs" && need !== "ready" })))
      .child(v().flex_1().min_w(0).gap(2)
        .child(h().h(22).min_w(0).gap(8).items_center()
          .child(div().flex_none().font_family(ID_FONT).text_size(TEXT.label).text_color(t.dim).child(ticketRef(work, target)))
          .child(div().id("collie-thread-title").flex_1().min_w(0).truncate().text_size(TEXT.title).font_medium().cursor_pointer()
            .on_click((e, cx) => { cx.stop_propagation(); copyTaskTitle(title, cx); cx.notify(); }).child(title)))
        .child(h().h(16).min_w(0).items_center()
          .child(div().flex_1().min_w(0).when(Boolean(report), (el) => el.child(report)))));
  }

  // Discover task-local roles for the detail tabs; never create or focus a global Herdr tab.
  syncAgents(cx) {
    const target = ticket()?.target;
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
    openViewer({ id: proof.id, title: proof.title ?? proof.id, machine: ticket()?.target?.machine ?? null });
  }

  receiptRow(t, receipt) {
    const refs = receiptProofRefs(receipt);
    return h().id(`ticket-receipt-${receipt.id}`).w_full().min_w(0).px(12).py(10).gap(10).items_start()
      .rounded(RADIUS.control).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((e, cx) => { cx.stop_propagation(); setShared("tasks.thread.receipt", receipt); cx.notify(); })
      .child(v().flex_1().min_w(0).gap(5)
        .child(h().min_w(0).gap(8).items_center().text_size(TEXT.label)
          .child(div().flex_none().font_family(ID_FONT).text_color(t.muted).child(receiptLabel(receipt)))
          .child(div().flex_none().text_color(t.dim).child(this.receiptTime(receipt)))
          .when(Boolean(refs.length), (el) => el.child(div().flex_none().text_color(t.accent).child("Proof"))))
        .child(div().min_w(0).text_size(14).font_medium().text_color(t.foreground).child(receiptTitle(receipt)))
        .when(Boolean(receipt.details), (el) => el.child(div().min_w(0).text_size(TEXT.label).text_color(t.muted)
          .child(selectableText(`ticket-receipt-preview-${receipt.id}`, receipt.details)))));
  }

  answerWork(option, cx, message = "") {
    if (this.actionBusy) return;
    const current = actionTicket();
    const work = current?.work, target = current?.target, receipt = current?.receipt ?? work?.receipt;
    const requestId = work?.request_id ?? null;
    const taskRef = work?.task_ref ?? target?.ref ?? receipt?.task?.id ?? null;
    const receiptRef = receipt?.id ?? null;
    if (!work || (!requestId && !taskRef)) {
      toast({ title: "Reply failed", body: "This Work has no Request or Task reference.", level: "error" });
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
        const args = ["reply", "--turn-id", freshTurnId(option ?? "reply")];
        if (work.space) args.push("--space", work.space);
        if (requestId) args.push("--request-id", requestId);
        if (taskRef) args.push("--task", taskRef);
        if (receiptRef) args.push("--receipt", receiptRef);
        if (option) args.push("--option", option);
        else {
          if (!message.trim()) throw new Error("Reply message is empty.");
          args.push("--message", message);
        }
        const result = await exec(COLLIE_CLI(), args);
        if (result.code !== 0) throw new Error(result.stderr?.trim() || result.stdout?.trim() || `Work ${option ?? "reply"} failed`);
        backToInbox();
        const title = { accept: "Accepted", archive: "Archived", drop: "Dropped", later: "Deferred", rework: "Rework started" }[option] ?? "Reply sent";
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

  openReply(work, target, receipt, cx) {
    cx.spawn((cx) => replyToCoordinator(work, target, receipt, cx));
  }

  openAccept(work, target, receipt) {
    setShared("collie.action", { work, target, receipt });
    closeActionOverlay();
    const id = openOverlay({ mod: "collie-inbox", kind: "dialog", frame: "none", width: 680, height: 520, props: { view: "accept-confirm", workId: work.id } });
    setShared("collie.acceptOverlay", id);
  }

  acceptConfirmView(t, cx) {
    const { work, target, receipt } = actionTicket();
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
          .child(div().text_size(13).child(selectableText("accept-receipt-details", receipt?.details ?? target?.details ?? "No details"))))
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
    const target = ticket()?.target;
    return v().id("ticket-receipt-detail").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(h().h(42).flex_none().px(12).items_center().border_b(1).border_color(t.border)
        .child(action("ticket-receipt-back", "← Detail", true, (cx) => { setShared("tasks.thread.receipt", null); cx.notify(); }, t)))
      .child(v().flex_1().min_h(0).overflow_y_scrollbar().p(16).gap(16)
        .child(v().flex_none().gap(6)
          .child(div().text_size(18).font_semibold().child(selectableText("ticket-receipt-title", receiptTitle(receipt))))
          .child(h().gap(8).items_center().text_size(TEXT.label)
            .child(div().font_family(ID_FONT).text_color(t.muted).child(receiptLabel(receipt)))
            .child(div().text_color(t.dim).child(this.receiptTime(receipt)))))
        .child(v().flex_none().gap(6)
          .child(div().text_size(TEXT.label).font_semibold().text_color(t.muted).child("Details"))
          .child(div().text_size(13).child(selectableText("ticket-receipt-details", receipt.details ?? ""))))
        .child(v().flex_none().gap(8)
          .child(h().items_center().gap(8)
            .child(div().text_size(TEXT.label).font_semibold().text_color(t.muted).child("Proof"))
            .when(Boolean(receipt.proof?.id), (el) => el.child(action("ticket-open-proof", "Open proof", true, () => this.openProof(receipt), t))))
          .when(Boolean(receipt.proof?.title), (el) => el.child(div().text_size(13).child(receipt.proof.title)))
          .children(refs.map((ref, index) => {
            const artifact = ref.startsWith("artifact:") ? ref.slice("artifact:".length) : null;
            return h().id(`ticket-proof-ref-${index}`).min_w(0).px(9).py(6).rounded(6).bg(t.chrome)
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

  detailRow(t, id, label, value) {
    if (value === null || value === undefined || value === "") return null;
    return h().id(`ticket-detail-${id}`).w_full().min_w(0).gap(12).items_start()
      .child(div().w(88).flex_none().text_size(TEXT.label).text_color(t.dim).child(label))
      .child(div().flex_1().min_w(0).text_size(13).text_color(t.foreground)
        .child(selectableText(`ticket-detail-text-${id}`, value)));
  }

  deliveryTimeline(t) {
    const list = shared("tasks.thread.receipts")?.list;
    if (!Array.isArray(list) || !list.length) return null;
    return v().id("ticket-delivery-history").flex_none().gap(6)
      .child(div().text_size(TEXT.label).font_semibold().text_color(t.muted).child("Delivery history"))
      .children(list.map((receipt) => h().id(`ticket-timeline-${receipt.id}`).w_full().min_w(0).gap(8).items_start()
        .rounded(RADIUS.control).px(8).py(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((e, cx) => { cx.stop_propagation(); setShared("tasks.thread.receipt", receipt); selectPage(RECEIPTS); })
        .child(div().flex_none().font_family(ID_FONT).text_size(TEXT.label).text_color(t.muted).child(receiptLabel(receipt)))
        .child(div().flex_none().text_size(TEXT.label).text_color(t.dim).child(this.receiptTime(receipt)))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(receiptTitle(receipt)))
        .when(Boolean(receiptProofRefs(receipt).length || receipt.proof?.id), (el) => el.child(div().flex_none().text_size(TEXT.label).text_color(t.accent).child("Proof")))));
  }

  detailView(t) {
    const currentTicket = ticket();
    const work = currentTicket?.work ?? {};
    const target = currentTicket?.target ?? null;
    const live = liveRoles(target, terminals());
    const stage = ticketStage(work, live);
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
      ["task", "Task", work.task_ref ? ticketRef(work, target) : null],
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
    return v().id("ticket-detail").size_full().min_h(0).bg(t.background).text_color(t.foreground).child(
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
    return v().id("ticket-receipts").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(v().flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2)
        .children(list.map((r) => this.receiptRow(t, r)))
        .when(!list.length, (el) => el.child(v().flex_1().items_center().justify_center().p(24).gap(6)
          .child(div().text_size(TEXT.title).text_color(t.muted).child("No delivery yet"))
          .child(div().text_size(TEXT.label).text_color(t.dim).child("A Receipt appears when this Task is ready.")))));
  }

  head(t, cx) {
    const cur = ticket();
    const root = v().id("collie-thread-head").size_full().min_h(0).bg(t.background).text_color(t.foreground);
    const work = cur?.work ?? null;
    if (!work) {
      return root.items_center().justify_center().px(18).text_size(TEXT.label).text_color(t.dim)
        .child("Pick a ticket from Inbox.");
    }
    const target = cur?.target ?? null, receipt = cur?.receipt ?? null;
    // A ticket just opened: load its Receipts now, even if its Task record is gone.
    const receiptRef = target?.ref ?? work.task_ref;
    if (receiptRef && this.receiptsKey !== receiptsKeyOf({ ...target, ref: receiptRef })) {
      cx.timer.after(0, (cx) => { this.pollReceipts(cx); cx.notify(); });
    }
    const live = isLive(target?.terminal);
    const helpers = taskAgents(target, this.agentTerms?.length ? this.agentTerms : terminals());
    const selected = shared("collie.ticket.agent") ?? null;
    const selectedAgent = selected ? helpers.find((agent) => agent.address === selected) : null;
    const active = find(layout(), BODY)?.active ?? DETAIL;
    const selectedEnded = selected && (!selectedAgent || (selectedAgent.state !== "finished" && !isLive(selected)));
    if (active === TERM && (selectedEnded || (!selected && !live))) cx.timer.after(0, () => showDetail());
    const shown = active === RECEIPTS ? "receipts" : active === DETAIL ? "detail" : selected ? `agent:${selected}` : "terminal";
    const segs = [
      ["detail", "Detail", {}],
      ["receipts", this.receiptsLabel(), {}],
      ["terminal", roleName("driver"), { disabled: !live }],
      ...helpers.map((agent) => [`agent:${agent.address}`, roleTabName(agent, helpers), {}]),
    ];
    return root.child(v().id("collie-thread-head-rows").size_full().pt(8).pb(12).gap(12).border_b(1).border_color(t.border)
      .child(v().flex_none().gap(8)
        .child(this.barRow(t, target))
        .child(this.taskBlock(t, { work, target, receipt })))
      .child(h().id("collie-thread-views").flex_none().px(EDGE).overflow_x_scroll()
        .child(segmented("collie-thread-mode", segs, shown, (pick, _e, cx) => {
          if (pick === "detail") showDetail();
          else if (pick === "receipts") {
            setShared("collie.ticket.agent", null);
            selectPage(RECEIPTS);
          } else if (pick === "terminal") cx.spawn(async (cx) => { await showTerminal(cx); cx.notify(); });
          else {
            const agent = helpers.find((item) => `agent:${item.address}` === pick);
            if (agent) cx.spawn(async (cx) => { await showTerminal(cx, agent, roleTabName(agent, helpers)); cx.notify(); });
          }
        }))));
  }

  render(cx) {
    const t = theme();
    if (this.view === "head") return this.head(t, cx);
    if (this.view === "receipts-panel") return this.receiptsPanelView(t);
    if (this.view === "detail") return this.detailView(t);
    if (this.view === "receipts") return this.receiptsView(t, cx);
    if (this.view === "action-menu") return this.actionMenuView(t);
    if (this.view === "space-filter") return this.spaceFilterView(t);
    if (this.view === "accept-confirm") return this.acceptConfirmView(t, cx);
    return this.queue(t);
  }
}
