// Chat: an agent's conversation as a chat, read from the agent's own session log, with a
// box to write to it. The agent keeps running in its terminal; this only shows it another way.
// Opened by the `pane-chat` header's Chat / Terminal switch in the agent pane's spot: the
// agent's terminal is parked (running, without a pane) while this shows.
// Props: { terminal }: the agent's address ("t7", or "vps/t7" on another machine). After a
// restart from here the chat follows the new agent: it carries herdr.chat.origin=<props terminal>.
// Or, a chat with no agent yet (a space's Assistant tab, made by mods/assistant):
// { role: "assistant", template, space, folder, slot }. Its first message starts the agent
// (the template) parked behind this chat with that message as its task; shared
// "assistant.slots"[slot] = { space, tab, pane, folder } says which pane and tab it is. When
// that agent ends, the chat is empty again.
//
// The box takes pasted or dropped files (attach.js), suggests slash commands (slash.js)
// and keeps an unsent draft per agent in data/chat-drafts. Under it, the model button says
// what the agent runs on and opens a picker (mods/collie-chat-models) to restart it with other
// choices (agent.js).
// Hovering a message shows its actions in a small bar over its top corner: react, reply (quote),
// copy, and rewind (the CLI's own) or fork.
// As Shepherdr's chat (docs/chat.md): a CLI stopped on its own first screen (trust, theme, sign
// in) shows it as a card to answer here (screens.js; a task worker's also in its Assistant's
// chat); an agent whose resumed session is gone starts a new one by itself (lostSession());
// /model opens the model picker instead of reaching the CLI; long replies fold with Show more;
// a day's line (Today, Yesterday, ...) goes where a new day starts.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, Scrollbar, ScrollHandle, TextView, InputState, Input } from "gpui-base";
import { focused, props, run, theme, home, hc, exec, shared, setShared, watchFolder, window, settings, playSound, notify, appHome, readTextFile, writeTextFile, nextCommand, openOverlay, knownAgents, machines } from "herdr";
import { agents, panes, terminals, spaces, inRender } from "./live.js";
import { client } from "./lib/collie-client.js";
import * as fs from "fs/promises";
import { FIND, LOG, Conversation, records, resultText, summary, excerpt, names, pilotLine } from "./core/chat-log.js";
import { BgJobs } from "./core/bg-jobs.js";
import { fillBox } from "./core/box.js";
import { ChatReader } from "./core/chat-reader.js";
import { words, howAnswered, codexOnScreen, codexSteps } from "./core/asks.js";
// The rows' words and rules the web app's chat draws by too (core/chat-view.js).
import { WORDS, clock, bgGroups, subagentsOf, subagentWord, senderName, briefLabel, firstUser, firstKeys, literal, fromName, sentTo, selfName, initialOf, newsWords, unsigned, ownWords, fitThumbs, bandActs, bandOrder, imagesLine, questionsBelow, notSent, elapsed, reportMsg, doingWords, LOST, lostMessage, shellWord, sessionStarted, sessionFailed, argvCli } from "./core/chat-view.js";
// Sending the person's words, as the web app does (core/send.js).
import { refusal, taskTag, messageBody, replyInstead, steerNow, reactionLine, mentionedIn, sendTyped, SETTLE } from "./core/send.js";
// hc whose send goes as the person, with no caller: never "Another agent" on another machine (SHEP-3, core/person.js).
import { asPerson } from "./core/person.js";
import { AskCards, linkCtl } from "./cards.js";
import { chatRequest } from "./core/chat-request.js";
import * as strips from "./strips.js";
import { button, copyable, red, green, amber, H, RADIUS, TEXT, setSelectArmed, rememberSelection, rememberedSelection, toast, toastWho, plainError } from "./lib/ui.js";
import { noteChatArea } from "./artview.js";
import { KEY_HOLDER, holdKeys, keysElsewhere } from "./keyholder.js";
import { SecretCards } from "./secret-card.js";
import * as secrets from "./secrets.js";
import { taskDot, ownProgress } from "./dot.js";
import * as attach from "./attach.js";
import * as slash from "./slash.js";
import * as mentions from "./core/mentions.js";
import * as agent from "./agent.js";
import { cleanCommand } from "./core/clean-env.js";
import * as choices from "./settings.js";
import { FrameNotify } from "./core/frame-notify.js";

import { markRead, onScreen, unread } from "./unread.js";
import { notifies } from "./notify.js";
import { ScreenWatch, screenStrips, openCard, cardsOf, starting, cliOf } from "./screens.js";
import { dayLabel, dayOf } from "./days.js";
import { LABELS } from "./core/labels.js";
import Inbox from "./inbox.js";
import { guardView } from "./lib/log.js";

// macOS text-editing chords the shared Textarea does not provide. Bound as actions because the
// textarea keeps most keys before they reach on_key_down.
const MAC_ACTIONS = new Map();
const MAC_BINDINGS = [];
for (const [chord, key, mods] of [
  ["ctrl-a", "a", { control: true }], ["ctrl-e", "e", { control: true }],
  ["ctrl-f", "f", { control: true }], ["ctrl-b", "b", { control: true }],
  ["ctrl-p", "p", { control: true }], ["ctrl-n", "n", { control: true }],
  ["ctrl-d", "d", { control: true }], ["ctrl-h", "h", { control: true }],
  ["ctrl-k", "k", { control: true }], ["ctrl-w", "w", { control: true }],
  ["ctrl-t", "t", { control: true }], ["ctrl-y", "y", { control: true }],
  ["alt-left", "left", { alt: true }], ["alt-right", "right", { alt: true }],
  ["alt-up", "up", { alt: true }], ["alt-down", "down", { alt: true }],
  ["alt-backspace", "backspace", { alt: true }], ["alt-delete", "delete", { alt: true }],
  ["cmd-left", "left", { platform: true }], ["cmd-right", "right", { platform: true }],
  ["cmd-up", "up", { platform: true }], ["cmd-down", "down", { platform: true }],
  ["cmd-backspace", "backspace", { platform: true }], ["cmd-delete", "delete", { platform: true }],
  ["shift-ctrl-f", "f", { control: true, shift: true }], ["shift-ctrl-b", "b", { control: true, shift: true }],
  ["shift-ctrl-p", "p", { control: true, shift: true }], ["shift-ctrl-n", "n", { control: true, shift: true }],
  ["shift-alt-left", "left", { alt: true, shift: true }], ["shift-alt-right", "right", { alt: true, shift: true }],
  ["shift-alt-up", "up", { alt: true, shift: true }], ["shift-alt-down", "down", { alt: true, shift: true }],
  ["shift-cmd-left", "left", { platform: true, shift: true }], ["shift-cmd-right", "right", { platform: true, shift: true }],
  ["shift-cmd-up", "up", { platform: true, shift: true }], ["shift-cmd-down", "down", { platform: true, shift: true }],
]) {
  const action = `chat_mac_${MAC_ACTIONS.size}`;
  MAC_ACTIONS.set(action, { key, mods });
  MAC_BINDINGS.push({ keystroke: chord, action });
}

// One door to the service: the client. A mod runs in a sandbox with no network of its own, so the
// client goes out through Herdr's bridge — `exec` of the installed `collie` — and says what a
// failure was: refused, unreachable, malformed or timed out.
let api = null;
const apiClient = () => (api ??= client({ exec, bin: `${appHome()}/bin/collie` }));

// Messages a page of history holds: the newest page first, earlier ones as the person scrolls up.
const PAGE = 80;
// At most this many log records (and opened tool outputs) kept in memory per chat: past it, the
// oldest go (scrolling to the top reads them again).
const KEEP = 2000;
// The conversation's width at most, in px: lines stay readable in a wide pane.
const COLUMN = 760;
// Extra transcript rows drawn above and below the viewport, so the window follows a scroll.
const TRANSCRIPT_PAD = 600;
const KINDS = { "claude-code": "claude", claude: "claude", codex: "codex", omp: "omp", "oh-my-pi": "omp", pi: "pi" };
const AGENT_KEYS = ["claude", "codex", "omp", "pi"];
// Rows whose own text can be drag-selected: a drag over them is not a row click.
const TEXT_ROWS = new Set(["user", "pending", "agent", "brief", "think", "code", "ask"]);
const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
// The role templates' folder on the machine a command runs on (sh -c prefix: $dir).
const TEMPLATE = 'dir="$HOME/.config/herdr-core/templates"; ';
// Collie's own system role prompts ship with its runtime; every other template is Herdr's. A one-off
// start is still written to Herdr's store, because that is where hc run resolves a template by name.
const RUNTIME_TEMPLATES = 'dir="$HOME/.local/share/collie/templates"; ';
const SYSTEM_ROLES = new Set(["assistant", "driver"]);
// Whether a machine's layout is here now (it's connected); this computer always is.
const online = (machine) => !machine || machines().find((m) => m.name === machine)?.layout === "ready";
const same = (a, b) => norm(a) === norm(b);
// The person's words into the agent's terminal: plain input from them, here and on another machine (core/person.js).
const personHc = asPerson({ hc, exec });
// This machine's name in herdr-core, once known: another machine's agent writes our terminals as "<it>/t75" (SHEP-12).
let ownName = null, askedName = false;
const coreName = () => {
  if (!askedName) { askedName = true; hc(["server", "status"]).then((r) => { ownName = JSON.parse(r.stdout || "{}")?.core?.name || null; }).catch(() => { askedName = false; }); }
  return ownName;
};
// When an ask was made: its id is <terminal>.<seconds>.<pid> (ask-hook.sh), taken at the end of
// that second so it sits after what was said in it.
const askAt = (id) => { const p = String(id).split("."); const sec = Number(p[p.length - 2]); return Number.isFinite(sec) && sec > 1e9 ? sec * 1000 + 999 : Date.now(); };
// A space's Assistant (its assistant), whose alerts follow the space's Notify.
const assistant = (k) => k?.labels?.[LABELS.role] === "assistant";
// Why hc didn't do it: { kind, message } from its JSON error ("blocked": a dialog is open), else its words.
// The composer's round buttons (Send and attach), and the height of its text row
// (one line of the box).
const ROUND = 28, TEXT_ROW = 34;
// Image thumbnails: the box's files are squares this many px, this far apart; under sent
// messages each image keeps its shape, fitted in THUMB_ONE (one image) or THUMB_MANY (w, h).
const THUMB = 56, THUMB_GAP = 6;
// ONE row under each message, its band (a list row of its own), on the message's side (left
// for the agent, right for the person), the reaction pills flush under the bubble's outer edge
// and the smiley to add one beside them, each side the other's mirror: on the person's the time
// (dim), reply, copy, rewind, the smiley and then the pills (furthest right); on the agent's the
// pills (furthest left), the smiley, fork, copy, reply and then the time. The pills always show; the rest only while the pointer is on the message, in room
// that is always kept, so nothing moves. barLayout() places every part; hitBar() reads the
// same places.
// One even rhythm on a 4 px scale (spaced()): under every message its band, always kept: BAND_IN
// of air under the bubble, then the actions' row (ACT tall, pills or not). Then every block (a
// message with its band, a run of quiet lines, a card) is GAP from the next, so the row never
// touches what follows and the room above a bubble is the room after a row.
const ACT = 22, ACT_GAP = 2, BAND_IN = 4, ACT_ROW = BAND_IN + ACT, GAP = 16;
// Quiet lines (tools, "Message from …", artifact lines) sit tight: each is its line with QUIET_PY
// above and below (a tools row's hover box), no more. QUIET_IN: how far their words' ink sits
// inside the row's top and bottom edges (QUIET_PY, then the small text's own leading; the
// baseline sits a little higher than the caps sit low), measured from the window.
const QUIET_PY = 1, QUIET_IN = { top: 5, bottom: 6 };
// A long reply folds (Show more) when it would run past FOLD_TALL lines (estimated from its
// words), to its first FOLD lines; LINE_H is a reply's line in px.
const FOLD = 20, FOLD_TALL = 28, LINE_H = 21;
// A session that is gone (LOST), what the new agent hears (lostMessage) and the chat's note: core/chat-view.js, as
// the service restarts one for the web app.
// The picker's row a typed name means (/model sonnet, /model claude-opus-5-5, /model gpt-5):
// { agent, model }, or null. `menus`: agent.js menuFor() per agent.
function findModel(menus, name) {
  const n = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9.]+/g, "");
  const qs = [n(name), n(agent.modelName(name))];
  const rows = Object.entries(menus ?? {}).flatMap(([a, m]) => (m?.models ?? []).map((r) => ({ agent: a, model: r.id, keys: [n(r.id), n(r.name)] })));
  const hit = rows.find((r) => r.keys.some((k) => qs.includes(k))) ?? rows.find((r) => r.keys.some((k) => qs.some((q) => q && k.startsWith(q))));
  return hit ? { agent: hit.agent, model: hit.model } : null;
}
// About how many lines words take at a width (px), for a row's height before it's measured.
const wrapLines = (text, width) => String(text ?? "").split("\n").reduce((n, l) => n + Math.max(1, Math.ceil((l.length * 7) / Math.max(120, width))), 0);
// What key() reads from a row (besides the shared context: find query, opened, results, views).
function sameKeyInput(a, b) {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || a.id !== b.id) return false;
  if (a.closed !== b.closed || a.streaming !== b.streaming) return false;
  if (a.from !== b.from || Boolean(a.failed) !== Boolean(b.failed) || Boolean(a.late) !== Boolean(b.late)
    || Boolean(a.waiting) !== Boolean(b.waiting) || Boolean(a.images) !== Boolean(b.images)) return false;
  if ((a.files?.length ?? 0) !== (b.files?.length ?? 0)) return false;
  if ((a.paths?.length ?? 0) !== (b.paths?.length ?? 0)) return false;
  if ((a.pills?.length ?? 0) !== (b.pills?.length ?? 0)) return false;
  if (a.pills) for (let i = 0; i < a.pills.length; i++) {
    const p = a.pills[i], q = b.pills[i];
    if (!q || p.emoji !== q.emoji || Boolean(p.you) !== Boolean(q.you) || Boolean(p.agent) !== Boolean(q.agent)) return false;
  }
  if (Boolean(a.bar) !== Boolean(b.bar)) return false;
  if (a.kind === "cardstrip" && (a.sig !== b.sig || Boolean(a.first) !== Boolean(b.first) || Boolean(a.last) !== Boolean(b.last))) return false;
  if (a.clip !== b.clip || Boolean(a.open) !== Boolean(b.open)) return false;
  if (a.kind === "day" && a.text !== b.text) return false;
  if (Boolean(a.top0) !== Boolean(b.top0) || Boolean(a.bot0) !== Boolean(b.bot0)) return false;
  if ((a.h ?? "") !== (b.h ?? "")) return false;
  if ((a.steps?.length ?? 0) !== (b.steps?.length ?? 0)) return false;
  return true;
}
// A folded reply's words that show: the lines (as wrapLines counts them at `width`) filling `h`
// px, and a few more under the fade (the estimate can run short); a long paragraph is cut where
// its last one ends. Only those are laid out: a folded reply drawn whole under its clip was far
// taller than its row, and scrolling up into one blanked the list (#590).
const shownLines = (text, h, width) => {
  const per = Math.floor(Math.max(120, width) / 7);
  const out = [];
  let room = Math.ceil(h / LINE_H) + 3;
  for (const l of String(text ?? "").split("\n")) {
    if (room <= 0) break;
    const n = wrapLines(l, width);
    out.push(n > room ? l.slice(0, room * per) : l);
    room -= n;
  }
  return out.join("\n");
};
const ICONS = { copy: "copy", reply: "reply", rewind: "rewind", fork: "git-fork", react: "smile-plus" };
// Reaction pills: this wide and tall (inside the ACT row, so they sit on the icons' center line
// without towering over them), this far apart; and the gap between them and the smiley.
const PILL = 46, PILL_H = 20, PILL_GAP = 4, PILL_EDGE = 6;
// A task's id as shown and typed: collie's PREFIX-n (`ref`, e.g. HAT-1), else #n.
const taskRef = (x) => (x?.ref ? String(x.ref) : `#${x?.id}`);
// collie's status, as core/mentions.js TASK_RANK orders tasks
const SECTION_DOT = { needs: "need", need: "need", working: "work", work: "work", ready: "ready", todo: "todo", done: "done" };
// Task chips under a message: this wide, this far apart.
const TASK = 170, TASK_GAP = 6;
// The picker's Frequently used before there is any history.
const FREQUENT = ["👍", "👎", "❓", "✅", "👀", "🎉", "❤️", "🔥", "🙏"];
const safe = (s) => String(s).replace(/[^\w.-]/g, "_");
// Threads (a thread's dialog): shared "collie-chat.threads" = { [pane]: { terminal, task, title } }, only
// panes still there; and the one showing a worker.
const threads = () => Object.fromEntries(Object.entries(shared("collie-chat.threads") ?? {}).filter(([p]) => panes().some((x) => x.pane === p && x.mod === "collie-chat")));
const threadOf = (terminal) => Object.entries(threads()).find(([, v]) => v?.terminal === terminal)?.[0] ?? null;
// A task, its worker, or the task list: Collie's Inbox (its queue and item view), never a
// Tasks panel: the panel's chat drill-in went with Shepherdr.
const openInbox = () => {
  run("layout.select", { stack: "panel-body", child: "collie" });
  run("layout.select", { stack: "collie", child: "collie-list" });
  run("layout.show", { id: "panel" });
};
// How a card's answer went, for its quiet line ("Allowed in the chat"); null for no decision
// (the terminal asks instead).

// An answer to a waiting hook (ask-hook.sh prints it as Claude's decision), the one way every
// copy of a card delivers. First how it went (the hook's end/<id>), for the ask's other copies:
// they read it once the request is gone.
async function answerAsk(dir, id, text, how) {
  if (how) await writeTextFile(`${dir}/end/${id}`, `${how}\n`, null).catch(() => {});
  await writeTextFile(`${dir}/ans/${id}.json`, text, null).catch(() => {});
}
// The person's words keep the line breaks they typed: markdown joins single lines, so each one
// becomes a hard break (outside code fences, which keep theirs). A "<word>" they typed shows as
// typed, not read as HTML and dropped (core/chat-view.js literal(), #591).
const typed = (text) => literal(String(text).split(/(```[\s\S]*?(?:```|$))/).map((part, i) => (i % 2 ? part : part.replace(/([^\n])\n(?!\n)/g, "$1  \n"))).join(""));

// An agent message in parts: markdown, and fenced code blocks (drawn with a Copy bar).
function parts(text) {
  const out = [];
  const re = /^```([^\n`]*)\n([\s\S]*?)\n```[ \t]*$/gm;
  let at = 0, m;
  while ((m = re.exec(text))) {
    const before = text.slice(at, m.index).trim();
    if (before) out.push({ type: "md", text: before });
    out.push({ type: "code", lang: m[1].trim(), code: m[2] });
    at = m.index + m[0].length;
  }
  const rest = text.slice(at).trim();
  if (rest) out.push({ type: "md", text: rest });
  return out;
}

let bound = false;

class Chat extends View {
  init(_props, cx) {
    const P = props();
    this.origin = P?.terminal ?? null;
    this.addr = this.origin;
    // No agent yet (a Assistant tab): it may have started one already (this slot's label).
    this.role = P?.role ?? null;
    this.slot = P?.slot ?? null;
    // A thread: another agent's chat in a dialog ({ terminal, thread: true, title }), opened from
    // a subagent's row. The same conversation, box and cards, but only a view: it never claims
    // the worker's herdr.chat, never gives it a pane, and leaving it leaves the worker running.
    this.thread = P?.thread === true;
    // A task whose agent ended: its conversation from that agent's own log, kept by collie
    // ({ path, kind }), and the task ({ machine, folder, slug, id }) for its Resume.
    this.endedLog = this.thread ? P?.log ?? null : null;
    this.taskKey = this.thread ? P?.key ?? null : null;
    // Its task's id (HERD-12), for the box's "Message HERD-12".
    this.taskRef = P?.task ?? null;
    this.tasks = [];
    this.spaceTasksHash = "";
    if (!this.addr && this.role && this.slot) this.addr = this.slotAgent();
    this.machine = this.addr?.includes("/") ? this.addr.split("/")[0] : null;
    this.phase = "finding";
    this.conv = null;
    this.convGeneration = (this.convGeneration ?? 0) + 1;
    this.rowsCache = null;
    this.path = null;
    this.reset();
    this.pending = [];
    this.opened = new Set();
    this.results = new Map();
    this.pinned = true;
    this.width = 600;
    this.heights = new Map();
    // A row's last measured content and time, both bounded with heights (setHeight()).
    this.measuredAt = new Map();
    this.heightsFor = Math.floor(this.width / 8);
    this.totalHeight = 0;
    this.sizes = [];
    this.rowOffsets = [];
    this.offsetPrefix = 0;
    this.heightReads = 0;
    this.heightHits = 0;
    this.measureQueue = new Set();
    this.measureContent = new Map();
    this.frameNotify = new FrameNotify();
    // Bumped whenever the heights are forgotten: the measuring boxes get new ids with it, so
    // each reports its size again. A box that kept its id reports only a change, and a row
    // whose height came out the same at the new width then stayed on its guess (squeezed).
    this.measureGen = 0;
    this.range = null;
    this.scroll = ScrollHandle.new();
    this.scrollTop = 0;
    this.scrollSeen = 0;
    this.scrollTarget = null;
    this.revealTried = null;
    this.wheelAt = 0;
    this.selection = null;
    this.lastSelection = null;

    // Its placeholder is drawn by composer(): it changes while a card asks ("Reply instead…").
    this.box = TextareaState.new({ placeholder: "" });
    this.box.set_rows(1);
    // Ctrl+Enter (the textarea's secondary submit): held until the agent is free.
    this.box.on("submit", (e, cx) => { if (!e?.shift) this.enter(cx, Boolean(e?.secondary)); });
    this.box.on("focus", (_e, cx) => { this.focused = true; noteChatArea(this.areaKey(), { focus: true, at: Date.now() }); holdKeys(this.areaKey()); cx.notify(); });
    this.box.on("blur", (_e, cx) => { this.focused = false; noteChatArea(this.areaKey(), { focus: false, at: Date.now() }); cx.notify(); });
    this.box.on("change", (_e, cx) => {
      // A big paste (over 8 KB or 200 lines) becomes a text file to send, not text in the box.
      const was = this.lastValue ?? "", now = this.box.value();
      this.lastValue = now;
      if (now.length - was.length > 8192 || now.split("\n").length - was.split("\n").length > 200) {
        let a = 0;
        while (a < was.length && was[a] === now[a]) a++;
        let b = 0;
        while (b < was.length - a && was[was.length - 1 - b] === now[now.length - 1 - b]) b++;
        const pasted = now.slice(a, now.length - b);
        const rest = was.slice(0, a) + was.slice(was.length - b);
        this.box.set_value(rest);
        this.lastValue = rest;
        cx.spawn(async (cx) => { const f = await attach.textFile(pasted); if (f) { this.addFiles([f]); this.saveSoon(cx); cx.notify(); } });
        return;
      }
      // Copied files pasted as text (file:// lines) become attachments.
      const v = this.box.value();
      if (/^file:\/\/\S/m.test(v)) {
        const found = v.split("\n").filter((l) => /^file:\/\/\S+$/.test(l.trim())).map((l) => decodeURIComponent(l.trim().slice(7)));
        this.addFiles(attach.paths(found));
        this.box.set_value(v.split("\n").filter((l) => !/^file:\/\/\S+$/.test(l.trim())).join("\n"));
      }
      this.slashSel = 0;
      // Editing a recalled message makes it a new one: arrows move in it again.
      if (this.recall >= 0 && this.box.value() !== this.recalled) this.recall = -1;
      this.sizeBox();
      this.saveSoon(cx);
      cx.notify();
    });
    // A paste with no text: the clipboard's image or copied files become attachments.
    this.box.on("paste_other", (_e, cx) => cx.spawn(async (cx) => {
      const got = await attach.fromClipboard().catch(() => []);
      if (got.length) { this.addFiles(got); this.saveSoon(cx); cx.notify(); }
    }));
    this.wasFocused = false;
    // Up/Down/Tab/Escape reach the textarea first, which keeps them. While the "/" list shows
    // (chat_slash) or the box is empty or showing a recalled message (chat_recall), these
    // bindings turn them into this chat's own actions instead (on_action in composer()).
    if (!bound) {
      bound = true;
      const keys = [];
      for (const ctx of ["Input", "TextArea", "Textarea"]) {
        keys.push({ keystroke: "up", action: "chat_slash_up", context: `chat_slash > ${ctx}` },
          { keystroke: "down", action: "chat_slash_down", context: `chat_slash > ${ctx}` },
          { keystroke: "tab", action: "chat_slash_take", context: `chat_slash > ${ctx}` },
          { keystroke: "escape", action: "chat_slash_close", context: `chat_slash > ${ctx}` },
          { keystroke: "escape", action: "chat_stop", context: `chat_stop > ${ctx}` },
          { keystroke: "escape", action: "chat_find_close", context: `chat_find > ${ctx}` },
          { keystroke: "enter", action: "chat_find_next", context: `chat_find > ${ctx}` },
          { keystroke: "shift-enter", action: "chat_find_prev", context: `chat_find > ${ctx}` },
          { keystroke: "up", action: "chat_recall_up", context: `chat_recall > ${ctx}` },
          { keystroke: "down", action: "chat_recall_down", context: `chat_recall > ${ctx}` });
      }
      for (const base of ["chat_composer", "chat_slash", "chat_recall"]) {
        for (const ctx of ["Input", "TextArea", "Textarea"]) {
          for (const b of MAC_BINDINGS) keys.push({ ...b, context: `${base} > ${ctx}` });
        }
      }
      try { cx.bind_keys(keys); } catch {}
    }
    // Asks from Claude's PermissionRequest hook (ask-hook.sh), oldest first: { id, req, words }.
    this.asks = [];
    this.askDir = `${appHome()}/data/chat-asks`;
    // Asks that closed, each a quiet line in the conversation saying how ("Answered in the
    // terminal"): { id, title, how, at }. Kept per agent across reloads.
    this.askEnds = [];
    // The box's extras: files to send, a quoted message, messages held until the agent is free.
    this.files = [];
    this.quote = null;
    this.queue = [];
    this.recall = -1;
    this.slashSel = 0;
    this.slashOff = null;
    this.cmds = [];
    // "#": the spaces this agent's machine reaches (core/mentions.js) and the ones picked into the box
    this.reach = null;
    this.picked = [];
    // "@": the tasks picked into the box (core/mentions.js taskToken at send)
    this.pickedTasks = [];
    this.copied = null;
    this.rightHandled = false;
    this.note = null;
    this.dflt = null;
    this.argv = null;
    this.press = null;
    this.selectArmed = false;
    setSelectArmed(false);
    this.views = {};
    this.myReacts = new Map();
    // Words written in the box while a card asked, which answered it: shown as the person's,
    // after the conversation item that was last when they went ({ id, text, after }).
    this.replied = [];
    // Question cards: their state per ask, and the keyboard for their arrows and digits.
    this.cards = new AskCards({
      reply: (ask, text, cx) => this.reply(ask, text, cx),
      toTerminal: () => this.toTerminal(),
      chatAbout: () => this.box.focus(),
    }, cx.focus_handle());
    // An Assistant's chat: its tasks' workers' asks on the same cards (workerAsks()). Shown ones
    // by id, the requests being read, those answered here (until the hook lets them go).
    this.workerCards = new AskCards({
      reply: (ask, text, cx) => this.replyWorker(ask, text, cx),
      toTerminal: () => openInbox(),
      chatAbout: () => openInbox(),
    }, cx.focus_handle());
    // Codex's own questions (request_user_input, no hook): the same question card, its answer
    // pressed on Codex's screen (codexCard(), answerCodex()).
    this.codexCards = new AskCards({
      reply: (ask, text, cx) => this.answerCodex(ask, text, cx),
      toTerminal: () => this.toTerminal(),
      chatAbout: () => this.box.focus(),
    }, cx.focus_handle());
    this.codexAsk = null;
    this.shownAsks = new Map();
    // Secrets agents ask for (collie-secret ask): their masked cards, here and for the workers.
    this.secretCards = new SecretCards();
    // Kept or declined here: its quiet line, where its card was.
    this.secretCards.onEnd = (ask, how) => this.secretEnded(ask, how);
    // Cards' controls by id: their drawn widths, for which one a press was on (strips.js hit()).
    this.cardW = new Map();
    this.readingAsks = new Set();
    this.answeredAsks = new Set();
    // CLI start screens (screens.js): this agent's, and in an Assistant's chat its workers'.
    // A press on its way, and why one didn't go, by card.
    this.screens = new ScreenWatch((card) => this.screenAlert(card));
    this.screenBusy = new Set();
    this.screenErr = new Map();
    // Agents whose lost session this chat already started again (lostSession()).
    this.lostTried = new Set();
    // Long replies opened with Show more (by message id).
    this.unfolded = new Set();
    // Find in the chat (Ctrl+F): open, the current match.
    this.finding = false;
    this.findIdx = 0;
    this.findBox = InputState.new({ placeholder: WORDS.find });
    this.findBox.on("change", (_e, cx) => { this.findIdx = 0; this.findJump = true; cx.notify(); });
    // "Show thinking" is gone: so is its stored setting.
    if (shared("collie-chat.showThinking") != null) cx.timer.after(0, () => setShared("collie-chat.showThinking", null));
    this.uses = {};
    cx.spawn(async (cx) => {
      try { this.uses = JSON.parse(await fs.readFile(`${appHome()}/data/chat-emoji-uses.json`, "utf8")) ?? {}; } catch {}
      cx.notify();
    });
    this.viewAsked = new Set();
    this.restartReqAt = shared("collie-chat.restartreq")?.at ?? null;
    this.reactReqAt = shared("collie-chat.reactreq")?.at ?? null;
    this.lastRequestAt = shared("collie-chat.request")?.at ?? null;
    this.startReqAt = shared("collie-chat.startreq")?.at ?? null;
    // The working line's clock, once a second while the agent works; the rows over the box (its
    // subagents, its background shells) count seconds for their first minute, then minutes.
    let ticks = 0;
    cx.timer.every(1000, (cx) => {
      ticks++;
      const rows = [...this.helpers(), ...this.jobs()];
      if (this.status() === "working" || rows.some((r) => Date.now() - (r.at ?? 0) < 61000) || (rows.length && ticks % 30 === 0)) cx.notify();
    });
    // An Assistant's chat keeps its tasks current for their news lines (newsLines()): collie's own
    // statuses, the same as the Inbox's and the news it sends.
    cx.timer.every(8000, (cx) => {
      if (!this.assistant() || this.tasksLoading) return;
      this.tasksLoading = true;
      cx.spawn(async (cx) => {
        const was = this.taskSig();
        try { await this.loadSpaceTasks(); } finally { this.tasksLoading = false; }
        if (this.taskSig() !== was) cx.notify();
      });
    });
    // ... and its workers' start screens and lost sessions, as their own chats would (those are
    // seldom open): only workers that look starting, or that ended at a shell after a resume.
    cx.timer.every(2500, (cx) => {
      if (!this.assistant() || this.workersLooking) return;
      const by = this.workerTasks();
      const look = terminals().filter((k) => by.has(k.address) && (starting(k) || openCard(k.address) || this.lostCandidate(k)));
      if (!look.length) return;
      this.workersLooking = true;
      cx.spawn(async (cx) => {
        try {
          for (const k of look) {
            if (this.lostCandidate(k)) await this.checkLost(k.address, cx);
            else await this.screens.tick(k.address, k);
          }
        } finally { this.workersLooking = false; }
        cx.notify();
      });
    });
    // Drafts belong to the agent's first address (its origin), so they survive
    // Chat ⇄ Terminal, restarts from here, and app restarts.
    const labels = terminals().find((x) => x.address === this.addr)?.labels ?? {};
    this.originKey = labels[LABELS.chatOrigin] || (this.slot ? `slot:${this.slot}` : null) || this.addr || "none";
    this.typing = labels[LABELS.typing] ? { addr: this.addr, at: Number(labels[LABELS.typing]) || 0 } : null;
    this.draftFile = `${appHome()}/data/chat-drafts/${safe(this.originKey)}.json`;
    if (!this.addr && this.role) this.phase = "fresh";
    if (this.phase === "fresh") this.loadChoice(cx);
    this.loadFirst(cx, labels);
    if (this.addr || this.role) cx.spawn(async (cx) => { await this.loadDraft(cx); attach.prune(); });
    if (this.addr) cx.spawn(async (cx) => this.follow(cx));
    // A Assistant tab's chat that missed its agent (started, or Herdr restarted, before this
    // copy saw it) takes the slot's live agent as soon as one shows, instead of staying empty.
    if (this.slot && !this.thread) cx.timer.every(2000, (cx) => this.adoptSlot(cx));
    // The list drew nothing while it has rows (scrolled past its end, a height gone wrong):
    // forget the heights and go to the newest again. Checked rarely; redraws only then.
    cx.timer.every(1500, (cx) => {
      if (!this.blank) return;
      this.blank = false;
      this.resetHeights();
      this.anchor = null; this.pinned = true; this.stick = true;
      cx.notify();
    });
    if (this.addr && !this.machine) cx.spawn(async (cx) => this.watchAsks(cx));
    // Keys (keys.json "mod:chat") and the header's buttons (pane-chat) for this chat.
    // At most 5 s per wait (one pending nextCommand), so a reload's old build ends at its next
    // cx use instead of staying in memory.
    cx.spawn(async (cx) => {
      let cmd = null;
      for (;;) {
        cmd ??= nextCommand();
        const c = await Promise.race([cmd, cx.sleep(5000)]);
        if (c === undefined) continue;
        cmd = null;
        // From the shell: data/chat-sendreq.json = { pane, text, files? }, then `herdr-app do
        // chat.send` (with fill: true, the words go into the box instead; with thread:
        // { terminal, task, title }, the Inbox opens there instead).
        if (c === "send") {
          const f = `${appHome()}/data/chat-sendreq.json`;
          let req = null;
          try { req = JSON.parse(await fs.readFile(f, "utf8")); } catch {}
          const me = this.myPane();
          if (req?.pane && req.pane === me && req.secret) {
            // { secret: true }: the keyboard goes to the first secret card's masked box.
            await fs.unlink(f).catch(() => {});
            // Taken in render, once the card's box is there (secret-card.js focus()).
            this.focusSecret = Date.now();
            cx.notify();
          } else if (req?.pane && req.pane === me && req.thread?.terminal) {
            await fs.unlink(f).catch(() => {});
            openInbox();
          } else if (req?.pane && req.pane === me && req.fill) {
            await fs.unlink(f).catch(() => {});
            const v = String(req.text ?? "");
            this.box.set_value(v);
            this.box.set_selected_range({ start: v.length, end: v.length });
            this.box.focus();
            cx.notify();
          } else if (req?.pane && req.pane === me && String(req.text ?? "").trim()) {
            await fs.unlink(f).catch(() => {});
            // files: paths to go with it, as a drop gives them.
            const files = attach.paths(Array.isArray(req.files) ? req.files.map(String) : []);
            this.deliver({ id: `m${Date.now()}`, text: String(req.text).trim(), files, quote: null }, cx);
            this.pinned = true;
            this.stick = true;
            cx.notify();
          }
          continue;
        }
        // pane.go landed on this copy (mod.json "focusable"): the keyboard goes into its box;
        // a pane copy already does on focus (draw()), so again is harmless.
        if (c === "focus") { this.box.focus(); cx.notify(); continue; }
        if (focused()?.pane !== this.myPane()) continue;
        if (c === "find") this.openFind(cx);
        cx.notify();
      }
    });
  }

  // Forget what was read: another log file, or this one replaced.
  reset() {
    this.records = [];
    this.start = null;
    this.end = 0;
    this.conv = null;
    // What the agent left running in the background (core/bg-jobs.js), the row opened, and the
    // last lines each printed (job id -> text, while open), the ones being stopped.
    this.bgJobs = new BgJobs();
    this.jobOpen = null;
    this.jobOut = new Map();
    this.jobStopping = new Set();
    this.anchor = null;
    this.loadingEarlier = false;
  }

  // Closing (back to the terminal, or the pane goes): its flag goes, and a Codex agent's waiting
  // asks are released (Codex waits on the hook), so it asks in its terminal instead. Claude's stay
  // on the web's cards: its terminal shows its own prompt meanwhile.
  async close(cx) {
    this.box.release();
    this.findBox.release();
    this.scroll.release();
    if (!this.addr || this.machine) return;
    await exec("sh", ["-c", 'rm -f "$1/open/$2"; for f in "$1/req/$2".*.json; do [ -f "$f" ] && grep -q \'"turn_id"\' "$f" && : > "$1/ans/${f##*/}"; done; true', "x", this.askDir, this.addr]);
  }

  // ---- drafts -----------------------------------------------------------------------------

  async loadDraft(cx) {
    const text = await fs.readFile(this.draftFile, "utf8").catch(() => null);
    let d = null;
    try { d = JSON.parse(text ?? "null"); } catch {}
    if (!d) return;
    if (d.text && !this.box.value()) this.box.set_value(d.text);
    this.files = Array.isArray(d.files) ? d.files : [];
    this.quote = d.quote ?? null;
    this.queue = Array.isArray(d.queue) ? d.queue : [];
    cx.notify();
  }

  saveSoon(cx) {
    this.saveAt = Date.now();
    cx.timer.after(400, (cx) => { if (Date.now() - this.saveAt >= 380) cx.spawn(async () => this.saveDraft()); });
  }

  async saveDraft() {
    const d = { text: this.box.value(), files: this.files, quote: this.quote, queue: this.queue };
    this.markTyping(!!(d.text.trim() || d.files.length || d.quote));
    const empty = !d.text.trim() && !d.files.length && !d.quote && !d.queue.length;
    try {
      if (empty) { if (await fs.exists(this.draftFile)) await fs.unlink(this.draftFile); return; }
      await fs.mkdir(`${appHome()}/data/chat-drafts`, { recursive: true });
      await fs.writeFile(this.draftFile, JSON.stringify(d));
    } catch {}
  }

  // While the box holds unsent words, its agent's terminal says so (herdr.typing=<ms>, again each
  // minute while they stay, removed once they're sent or cleared): Herdr's news and other
  // automatic messages wait for them (collie's news.py, HERD-71).
  markTyping(on) {
    const addr = this.phase === "ended" ? null : this.addr, at = Date.now(), was = this.typing;
    if (on && addr && was?.addr === addr && at - was.at < 60000) return;
    if (!on && !was) return;
    this.typing = on && addr ? { addr, at } : null;
    if (was && was.addr && was.addr !== this.typing?.addr) hc(["label", was.addr, "herdr.typing="]).catch(() => {});
    if (this.typing) hc(["label", addr, `herdr.typing=${at}`]).catch(() => {});
  }

  addFiles(list) {
    for (const f of list) if (!this.files.some((x) => x.path === f.path)) this.files.push(f);
    this.files = this.files.slice(0, 20);
  }

  // ---- Claude's permission asks -------------------------------------------------------------

  // The hook's flag: this chat is showing. Touched every few seconds; stale after 15. From the
  // moment the chat knows its agent (not only once its conversation shows): an agent started
  // from here may ask in its first seconds, and without the flag the hook leaves it to the CLI.
  async flag() {
    if (this.machine || !this.addr || this.phase === "ended") return;
    await exec("sh", ["-c", 'mkdir -p "$1/open" "$1/req" "$1/ans" && touch "$1/open/$2"', "x", this.askDir, this.addr]);
  }

  async watchAsks(cx) {
    await exec("sh", ["-c", 'mkdir -p "$1/open" "$1/req" "$1/ans"', "x", this.askDir]).catch(() => {});
    for (;;) {
      await this.readAsks(cx);
      // One watch at a time, as for the log.
      this.askWatch ??= watchFolder(`${this.askDir}/req`).finally(() => { this.askWatch = null; });
      await Promise.race([this.askWatch, cx.sleep(5000)]);
    }
  }

  async readAsks(cx) {
    // Each request is named <terminal>.<time>.<hook pid>: one whose hook was killed (Claude or
    // Codex stopped it) is gone, so drop its file.
    const r = await exec("sh", ["-c", 'cd "$1/req" 2>/dev/null || exit 0; for f in "$2".*.json; do [ -f "$f" ] || continue; p=${f%.json}; p=${p##*.}; if kill -0 "$p" 2>/dev/null; then echo "$f"; else rm -f "$f"; fi; done; true', "x", this.askDir, this.addr]);
    const ids = r.stdout.split("\n").filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    const kept = this.asks.filter((a) => ids.includes(a.id));
    // Gone without an answer from here: the hook says how (data/chat-asks/end/<id>: answered
    // or declined in the terminal, the agent stopped), else Claude stopped waiting on it.
    for (const a of this.asks.filter((a) => !ids.includes(a.id))) {
      const how = (await readTextFile(`${this.askDir}/end/${a.id}`).catch(() => null))?.trim();
      this.askEnded(a, how || "No longer waiting");
    }
    let added = false;
    for (const id of ids) {
      if (kept.some((a) => a.id === id)) continue;
      const text = await readTextFile(`${this.askDir}/req/${id}.json`).catch(() => null);
      let req = null;
      try { req = JSON.parse(text ?? ""); } catch {}
      // Unreadable here: it can only be allowed in the terminal.
      const w = req ? words(req) : { kind: "permission", title: "Claude asks for something the chat can't read", detail: "", unread: true };
      kept.push({ id, req, words: w });
      added = true;
    }
    if (added || kept.length !== this.asks.length) {
      this.asks = kept;
      this.cards.keep(kept.map((a) => a.id));
      if (added) this.askAlert();
      cx.notify();
    }
  }

  // A new ask: the agent waits on the person, as when it's blocked.
  askAlert() {
    // A thread's worker alerts from its own tab's chat or the Inbox, not twice.
    if (this.thread) return;
    const mine = this.myPane();
    const looking = Boolean(mine) && focused()?.pane === mine && window()?.active;
    const k = terminals().find((x) => x.address === this.addr);
    if (assistant(k) && !notifies(k, "need")) return;
    if (settings()?.sounds?.enabled !== false) playSound("blocked");
    if (looking) return;
    const tab = mine && panes().find((p) => p.pane === mine)?.tab;
    toast({ title: `${toastWho(k)} · Needs you`, body: this.asks[0]?.words.title ?? "", level: "alert",
      action: tab ? { name: "tab.select", args: { id: tab } } : undefined });
  }

  // An ask closed: its quiet line. Questions have theirs from the log already (log.js "ask").
  askEnded(ask, how) {
    this.loadAskEnds();
    if (ask.words.kind === "questions" || this.askEnds.some((e) => e.id === ask.id)) return;
    this.askEnds = [...this.askEnds, { id: ask.id, title: ask.words.title, how, at: askAt(ask.id) }].slice(-20);
    try { localStorage.setItem(`askends:${this.addr}`, JSON.stringify(this.askEnds)); } catch {}
  }

  // This agent's closed asks, from before a reload.
  loadAskEnds() {
    if (this.askEndsOf === this.addr) return;
    this.askEndsOf = this.addr;
    try { this.askEnds = JSON.parse(localStorage.getItem(`askends:${this.addr}`) ?? "[]") ?? []; } catch { this.askEnds = []; }
  }

  // The card's answer goes to the waiting hook; it prints it as Claude's decision.
  reply(ask, text, cx) {
    this.asks = this.asks.filter((a) => a !== ask);
    const how = howAnswered(ask, text, "in the chat");
    if (how) this.askEnded(ask, how);
    cx.notify();
    // A task worker's ask may show in its Assistant's chat too: that copy reads how it went.
    cx.spawn(async () => answerAsk(this.askDir, ask.id, text, howAnswered(ask, text, this.thread || this.t?.labels?.[LABELS.task] ? "in the task's chat" : "in its chat")));
  }

  // ---- a task worker's asks (an Assistant's chat) ---------------------------------------------
  // The person's decision (DECISIONS, Tasks: "Answer from the Assistant's chat"): while a task's
  // worker asks (a permission, questions, a plan), its own card shows in the Assistant's chat
  // too, answerable there. The card sits in the timeline just under the task's needs-you line
  // (timelineCards()), headed by its task. One card per task (its oldest ask).
  // The Inbox's engine (inbox.js, run by the tab bar) keeps the hook asking for every
  // worker not on screen and lists the waiting requests: shared "inbox.asks" = [{ id, terminal }].
  // The answer goes as the worker's own chat sends it (answerAsk()); every copy then closes
  // with a quiet line saying how. Typing in the box still goes to the Assistant only.

  // This space's tasks by their agents' addresses.
  workerTasks() {
    const space = this.assistant(), out = new Map();
    if (!space || this.machine) return out;
    for (const x of this.spaceTasks ?? []) {
      if ((x.space ?? x.queue?.space) !== space || !x.ref) continue;
      for (const a of x.live ?? []) if (a.address && !out.has(a.address)) out.set(a.address, x);
    }
    return out;
  }

  // The worker asks to show now, one per task, in its rows' order. From render: a request not
  // read yet is read right after; one gone without an answer from here gets its quiet line.
  workerAsks(cx) {
    const by = this.workerTasks();
    const listed = (shared("inbox.asks") ?? []).filter((a) => by.has(a.terminal));
    const ids = new Set(listed.map((a) => a.id));
    for (const id of [...this.answeredAsks]) if (!ids.has(id)) this.answeredAsks.delete(id);
    const gone = [...this.shownAsks.values()].filter((a) => !ids.has(a.id));
    const unread = listed.filter((a) => !this.shownAsks.has(a.id) && !this.readingAsks.has(a.id));
    if (gone.length || unread.length) {
      for (const a of gone) this.shownAsks.delete(a.id);
      for (const a of unread) this.readingAsks.add(a.id);
      this.workerCards.keep([...this.shownAsks.keys(), ...unread.map((a) => a.id)]);
      cx.timer.after(0, (cx) => cx.spawn(async (cx) => {
        for (const a of gone) {
          if (a.answered) continue;
          const how = (await readTextFile(`${this.askDir}/end/${a.id}`).catch(() => null))?.trim();
          this.workerAskEnded(a, how || "No longer waiting");
        }
        for (const a of unread) {
          const x = by.get(a.terminal);
          let req = null;
          try { req = JSON.parse((await readTextFile(`${this.askDir}/req/${a.id}.json`).catch(() => null)) ?? ""); } catch {}
          const w = req ? words(req) : { kind: "permission", title: "Claude asks for something the chat can't read", detail: "", unread: true };
          this.readingAsks.delete(a.id);
          if ((shared("inbox.asks") ?? []).some((b) => b.id === a.id)) this.shownAsks.set(a.id, { id: a.id, terminal: a.terminal, req, words: w, ref: x.ref, title: x.title, at: Date.now() });
        }
        cx.notify();
      }));
    }
    const order = this.taskOrder ?? [];
    const rank = (a) => { const i = order.indexOf(a.ref); return i < 0 ? order.length : i; };
    const out = [];
    for (const a of [...this.shownAsks.values()].sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1))) {
      if (!this.answeredAsks.has(a.id) && !out.some((b) => b.ref === a.ref)) out.push(a);
    }
    // A worker asking for a secret (secret-card.js): its masked card too, when it asks nothing else.
    for (const [address, x] of by) {
      for (const s of this.secretCards.items(address)) {
        if (!out.some((b) => b.ref === x.ref)) out.push({ id: `secret:${address}:${s.name}`, terminal: address, ref: x.ref, title: x.title, words: { kind: "secret", title: `Secret: ${s.name}` }, secret: s });
      }
    }
    return out;
  }

  // Answered on its card here: the same delivery as the worker's own chat (answerAsk()).
  replyWorker(ask, text, cx) {
    this.answeredAsks.add(ask.id);
    ask.answered = true;
    const how = howAnswered(ask, text, "here");
    if (how) {
      // Questions say what was answered (the worker's log isn't in this chat).
      let picked = "";
      try { picked = Object.values(JSON.parse(text).hookSpecificOutput?.decision?.updatedInput?.answers ?? {}).join("; "); } catch {}
      this.workerAskEnded(ask, picked ? `${how}: ${picked}` : how);
    }
    cx.notify();
    cx.spawn(async () => answerAsk(this.askDir, ask.id, text, howAnswered(ask, text, "in the Assistant's chat")));
  }

  // A worker's ask closed: its quiet line here, with its task.
  workerAskEnded(ask, how) {
    this.loadAskEnds();
    if (this.askEnds.some((e) => e.id === ask.id)) return;
    this.askEnds = [...this.askEnds, { id: ask.id, title: `${ask.ref} · ${ask.words.title}`, how, at: askAt(ask.id) }].slice(-20);
    try { localStorage.setItem(`askends:${this.addr}`, JSON.stringify(this.askEnds)); } catch {}
  }

  // A secret ask kept or declined on its card here: its quiet line, at the card's moment.
  secretEnded(ask, how) {
    this.loadAskEnds();
    const id = `secret:${ask.address}:${ask.name}:${Date.now()}`;
    const ref = this.workerTasks().get(ask.address)?.ref;
    const at = this.seenAt(`s:${ask.address}|${ask.name}`);
    this.askEnds = [...this.askEnds, { id, title: `${ref ? `${ref} · ` : ""}Secret: ${ask.name}`, how, at }].slice(-20);
    try { localStorage.setItem(`askends:${this.addr}`, JSON.stringify(this.askEnds)); } catch {}
  }

  // When a chat first saw something with no time of its own (a secret ask): shared by every
  // chat (shared "collie-chat.cardseen"), so a task's chat opened later puts its card where it
  // appeared too. New ones go out after this render (render()).
  seenAt(key) {
    const known = shared("collie-chat.cardseen")?.[key] ?? this.seenNew?.[key];
    if (known) return known;
    this.seenNew = { ...(this.seenNew ?? {}), [key]: Date.now() };
    return this.seenNew[key];
  }

  // The cards waiting in this chat, each with its moment: this agent's own (an ask, a secret,
  // its start screen) and, in an Assistant's chat, its tasks' workers'. Each:
  // { id, at, strips, owner (its AskCards, for keys), ask, question (a questions card) }.
  timelineCards() {
    const out = [];
    for (const a of this.asks) out.push({ id: `card:${a.id}`, at: askAt(a.id), strips: this.cards.strips(a, { who: this.cli() }), owner: this.cards, ask: a, question: a.words.kind === "questions" });
    const cq = this.codexCard();
    if (cq) out.push({ id: `card:${cq.id}`, at: cq.at, strips: this.codexCards.strips(cq, { who: "Codex" }), owner: this.codexCards, ask: cq, question: true });
    for (const a of this.sasks ?? []) {
      if (!a.kept) out.push({ id: `card:s:${a.name}`, at: this.seenAt(`s:${a.address}|${a.name}`), strips: this.secretCards.strips(a, { who: this.cli() }) });
    }
    const own = this.addr && openCard(this.addr);
    if (own) out.push({ id: `card:${own.id}`, at: own.opened, strips: screenStrips(own, { who: this.cli(),
      busy: this.screenBusy.has(own.id), error: this.screenErr.get(own.id),
      press: (i, cx) => this.pressScreen(own, i, cx), toTerminal: () => this.toTerminal() }) });
    // A worker's: headed by its task, with the Inbox (its item) a quiet link at the right.
    const open = (id) => [linkCtl(`wask-open-${id}`, "Open chat", () => openInbox())];
    for (const a of this.wasks ?? []) {
      if (a.secret) {
        if (!a.secret.kept) out.push({ id: `card:${a.id}`, at: this.seenAt(`s:${a.secret.address}|${a.secret.name}`),
          strips: this.secretCards.strips(a.secret, { who: a.ref, links: open(a.id) }) });
      } else out.push({ id: `card:${a.id}`, at: askAt(a.id), owner: this.workerCards, ask: a,
        strips: this.workerCards.strips(a, { who: a.ref, links: open(a.id), terminal: false, chatHint: "Or write to it in its own chat." }) });
    }
    for (const [addr, x] of this.workerTasks()) {
      // Its secret asks' moments, noted even while a question of its hides them (seenAt()).
      for (const s of this.secretCards.items(addr)) if (!s.kept) this.seenAt(`s:${s.address}|${s.name}`);
      const card = openCard(addr);
      if (card) out.push({ id: `card:${card.id}`, at: card.opened, strips: screenStrips(card, { who: x.ref, links: open(card.id),
        busy: this.screenBusy.has(card.id), error: this.screenErr.get(card.id), press: (i, cx) => this.pressScreen(card, i, cx) }) });
    }
    return out;
  }

  // The agent's status. Parked behind this chat it isn't in agents(); the core's word then.
  status() {
    const a = agents().find((x) => x.address === this.addr);
    if (a) return a.status;
    const k = terminals().find((x) => x.address === this.addr);
    return ["working", "blocked", "done", "idle"].includes(k?.status) ? k.status : null;
  }

  // This chat's agent: hc get's record (locate()) with the live status and turn.
  ownTerminal() {
    const live = terminals().find((x) => x.address === this.addr);
    if (!this.t || this.t.address !== this.addr) return live ?? null;
    return live ? { ...this.t, status: live.status, turn: live.turn, state: live.state } : this.t;
  }

  log(args) {
    return exec("sh", ["-c", LOG, "log", args[0], KINDS[this.kind] ?? this.kind ?? "", ...args.slice(1)], { on: this.machine });
  }

  // ---- start screens and lost sessions ------------------------------------------------------

  // A new start-screen card: the agent waits on the person, as when it asks. A task's worker
  // alerts from its Assistant's chat (which put the card up), named by its task.
  screenAlert(card) {
    const k = terminals().find((x) => x.address === card.addr);
    const task = this.workerTasks().get(card.addr);
    if (card.addr === this.addr && assistant(k) && !notifies(k, "need")) return;
    if (settings()?.sounds?.enabled !== false) playSound("blocked");
    const mine = this.myPane();
    if (Boolean(mine) && focused()?.pane === mine && window()?.active) return;
    const tab = mine && panes().find((p) => p.pane === mine)?.tab;
    toast({ title: `${task?.ref ?? toastWho(k)} · Needs you`, body: `${card.cli} is waiting on its start screen.`, level: "alert",
      action: tab ? { name: "tab.select", args: { id: tab } } : undefined });
  }

  // A press on a start screen's choice (its card here or in the Assistant's chat).
  // Codex's open question (its log's ask with its questions) while it waits on its screen, as
  // an AskUserQuestion request for the question card; the same object while it stays open, so
  // the card keeps its picks.
  codexCard() {
    if (this.kind !== "codex" || this.status() !== "blocked") return null;
    const x = [...(this.conv?.items ?? [])].reverse().find((i) => i.kind === "ask");
    if (!x || x.closed || !x.questions?.length) return null;
    if (this.codexAsk?.item === x) return this.codexAsk;
    const req = { tool_name: "AskUserQuestion", tool_input: { questions: x.questions.map((q) => ({ question: q.text, header: q.header, multiSelect: false, options: q.choices })) } };
    this.codexAsk = { id: `cq-${x.id}`, at: x.at ?? Date.now(), item: x, req, words: words(req) };
    return this.codexAsk;
  }

  // The card's answer (as a hook's would be: core/asks.js answers() or a refusal) pressed on
  // Codex's screen, only while it shows these questions: picks and Other words (codexSteps),
  // Dismiss and "Chat about this" are Esc, "Answer in terminal" presses nothing.
  answerCodex(ask, text, cx) {
    let d = null;
    try { d = JSON.parse(text).hookSpecificOutput?.decision; } catch {}
    if (!d) return;
    const qs = ask.item.questions, map = d.updatedInput?.answers;
    cx.spawn(async (cx) => {
      const screen = (await hc(["read", this.addr]).catch(() => null))?.stdout ?? "";
      if (!codexOnScreen(screen, qs)) { toast({ title: "Codex", body: "Its screen shows something else now: answer it in the terminal.", level: "alert" }); return; }
      const steps = map ? codexSteps(qs, qs.map((q) => map[q.text] ?? "")) : [{ keys: ["esc"] }];
      for (const st of steps ?? []) {
        if (st.paste !== undefined) await hc(["send", "--force", this.addr, st.paste]).catch(() => null);
        else await hc(["keys", this.addr, ...st.keys]).catch(() => null);
        await cx.sleep(150);
      }
      cx.notify();
    });
  }

  pressScreen(card, i, cx) {
    if (this.screenBusy.has(card.id)) return;
    this.screenBusy.add(card.id);
    this.screenErr.delete(card.id);
    cx.notify();
    cx.spawn(async (cx) => {
      const err = await this.screens.press(card, i).catch((e) => String(e?.message ?? e));
      this.screenBusy.delete(card.id);
      if (err) this.screenErr.set(card.id, err);
      cx.notify();
    });
  }

  // A worker that may have ended at its shell after a resume (its CLI no longer runs there):
  // looked at once.
  lostCandidate(k) {
    return Boolean(k) && k.state === "live" && !cliOf(k) && !k.status && !this.lostTried.has(k.address);
  }

  // Did the agent at `addr` stop because the session it resumed is gone ("No conversation
  // found")? Then a new one starts by itself. Looked at once per agent.
  async checkLost(addr, cx, t = null) {
    if (this.lostTried.has(addr)) return false;
    this.lostTried.add(addr);
    if (!t) { try { t = JSON.parse((await hc(["get", addr, "--json"])).stdout || "null"); } catch {} }
    const kind = cliOf({ agent: argvCli(t?.argv) });
    const fresh = kind ? agent.freshArgv(kind, t?.argv) : null;
    if (!fresh) return false;
    if (t.state !== "live" && (t.exit_code ?? 1) === 0) return false;
    const screen = (await hc(["read", addr, "--lines", "40"]).catch(() => null))?.stdout ?? "";
    if (!LOST.test(screen.split("\n").slice(-30).join("\n"))) return false;
    // One start for it, whichever chat saw it first (its own, its Assistant's): shared "collie-chat.lost"
    // = { [address]: when }.
    const lost = shared("collie-chat.lost") ?? {};
    if (Date.now() - (lost[addr] ?? 0) < 120000) return true;
    setShared("collie-chat.lost", { ...Object.fromEntries(Object.entries(lost).filter(([, at]) => Date.now() - at < 120000)), [addr]: Date.now() });
    await this.lostSession(t, kind, fresh, cx);
    return true;
  }

  // As Shepherdr: the session is gone, so a new one starts in the same chat with a short
  // handover, and the chat says so in one quiet line (brief()). The agent still at its shell
  // (a task's worker) gets the new agent typed into that shell: the same terminal, labels and
  // task. One whose terminal ended starts again the way the model picker restarts (agent.js).
  async lostSession(t, kind, fresh, cx) {
    // A task's worker: its task's id (collie names its agents hat-4-fix-login).
    const named = /^([a-z][a-z0-9]*)-(\d+)(?:-|$)/.exec(t.name ?? "");
    const ref = this.workerTasks().get(t.address)?.ref ?? (t.labels?.[LABELS.task] && named ? `${named[1].toUpperCase()}-${named[2]}` : null);
    // An Assistant's role is in its first message (its template): it gets that again.
    const template = assistant(t) && !t.address.includes("/") ? await readTextFile(`${home()}/.local/share/collie/templates/assistant.md`).catch(() => null) : null;
    const msg = lostMessage({ ref, template });
    const mine = t.address === this.addr;
    if (mine) { this.note = { id: `note-${Date.now()}`, text: WORDS.sessionGone }; cx.notify(); }
    try {
      if (t.state === "live") {
        // hc send pastes the line into the shell and presses Enter.
        const r = await hc(["send", t.address, [...fresh, msg].map(shellWord).join(" ")]);
        if (r.code !== 0) throw new Error(refusal(r).message);
      } else {
        const pane = this.myPane();
        if (!mine || !pane) return;
        // collie would resume the same gone session again: its task starts it anew.
        if (t.labels?.[LABELS.task]) throw new Error("ask the Assistant to resume its task.");
        this.swapping = true;
        const next = await agent.restart(t, { argv: [...fresh, msg], resume: true, base: fresh }, pane);
        this.follow_to(next);
      }
      if (mine) this.note = { id: `note-${Date.now()}`, text: sessionStarted };
    } catch (e) {
      if (mine) this.note = { id: `note-${Date.now()}`, text: sessionFailed(String(e?.message ?? e)) };
    } finally {
      this.swapping = false;
    }
    if (mine) cx.timer.after(8000, (cx) => { this.note = null; cx.notify(); });
    cx.notify();
  }

  // ---- following the log --------------------------------------------------------------------

  // The agent's process and its log, again every few seconds: a /clear, a resume or a new
  // agent started in the same terminal writes another file.
  async locate(cx) {
    if (this.swapping) return;
    const r = await hc(["get", this.addr, "--json"]);
    let t = null;
    try { t = JSON.parse(r.stdout || "null"); } catch {}
    // Gone for good (removed after a restart from here), or unreachable for now (another
    // machine offline: try again later, don't call it ended).
    const gone = /not_found|no terminal/.test(`${r.stdout}\n${r.stderr}`);
    if (!gone && (!t || t.error)) return;
    if (gone || t?.state !== "live") {
      // Restarted from here (perhaps before Herdr restarted): the new agent carries the origin.
      const next = terminals().find((x) => x.state === "live" && x.address !== this.addr && x.labels?.[LABELS.chatOrigin] === this.originKey);
      if (next) { this.follow_to(next.address); return; }
      // It ended because the session it resumed is gone: a new one starts by itself.
      if (!gone && t && !this.thread && await this.checkLost(this.addr, cx, t)) return;
      // A thread's worker that ended: its conversation stays to read, the box goes (composer()).
      if (this.thread) {
        // Read once from its own log, when the list gave one (read-only, with Resume).
        const log = this.endedLog;
        this.endedLog = null;
        if (!this.path && log?.path && KINDS[log.kind]) { this.path = log.path; this.kind = KINDS[log.kind]; this.reset(); this.pinned = true; }
        else if (!this.conv && !this.path) this.set("ended", cx);
        if (!this.ended) { this.ended = true; cx.notify(); }
        return;
      }
      this.set("ended", cx);
      return;
    }
    // Parked behind this chat, the terminal lost core keep (terminal.park turns it off): turn it
    // back on, so the agent survives a lost core like any pane's terminal.
    // A thread only shows a task worker, which has no pane by design: its keep is Herdr's.
    if (!this.thread && t.keep === false && !t.labels?.[LABELS.tab] && !panes().some((p) => p.terminal === this.addr)) await hc(["keep", this.addr]);
    // The agent lost its link to this chat (herdr.chat) while it has no pane of its own: link it
    // again, or the header, the agents list and the sweep take it for an agent without a chat.
    // Only to the pane this chat last knew as its own, while that is still a chat pane.
    const pane = this.lastPane ?? (this.slot && this.slotRec()?.pane) ?? null;
    if (!this.thread && !this.swapping && !t.labels?.[LABELS.chat] && pane && !panes().some((p) => p.terminal === this.addr)
      && panes().some((p) => p.pane === pane && p.mod === "collie-chat")) await hc(["label", this.addr, `herdr.chat=${pane}`]);
    const kind = KINDS[String(t.status?.app ?? "").split("/").at(-1)] ?? KINDS[String(t.foreground?.name ?? "").split("/").at(-1)];
    // Back at its shell because the session it resumed is gone: a new agent starts there.
    if (!kind) { if (!(await this.checkLost(this.addr, cx, t))) this.set("unsupported", cx); return; }
    this.t = t;
    this.loadFirst(cx, t.labels);
    this.argv = t.foreground?.argv ?? t.argv ?? null;
    const pid = t.foreground?.pid;
    if (!pid) { if (this.phase !== "ready") this.set("none", cx); return; }
    // What the agent's own settings say (model, effort, speed), once per process.
    if (this.dfltFor !== `${kind}|${pid}`) {
      this.dfltFor = `${kind}|${pid}`;
      cx.spawn(async (cx) => { this.dflt = await agent.defaults(kind, this.machine); cx.notify(); });
      cx.spawn(async (cx) => { this.cmds = await slash.commands(kind, this.machine, t.foreground?.cwd ?? t.cwd); cx.notify(); });
      cx.spawn(async (cx) => { await this.loadTasks(); cx.notify(); });
      cx.spawn(async (cx) => { await this.loadReach(); cx.notify(); });
      if (this.assistant()) cx.spawn(async (cx) => { await this.loadSpaceTasks(); cx.notify(); });
    }
    const f = await exec("sh", ["-c", FIND, "chat", kind, String(pid)], { on: this.machine });
    let path = f.stdout.trim().split("\n").pop() ?? "";
    // Not in its session yet (no report, no turn): perhaps on its own start screen, which
    // shows as a card under an empty chat.
    if (!path && starting(t)) path = "pending";
    if (path === "pending") {
      // A Claude Code that hasn't written its first line yet has no file: an empty chat.
      if (this.phase === "finding") { this.kind = kind; this.conv = new Conversation(kind); this.start = 0; this.set("ready", cx); }
      return;
    }
    if (!path) { if (this.phase !== "ready") this.set("none", cx); return; }
    if (path !== this.path || kind !== this.kind) {
      this.path = path;
      this.kind = kind;
      this.reset();
      this.pinned = true;
    }
  }

  // Shows another terminal from now on (the agent was restarted).
  follow_to(addr) {
    this.addr = addr;
    this.flag();
    // The box comes back once the new agent's conversation shows: give it the keyboard again.
    this.wasFocused = false;
    this.machine = addr.includes("/") ? addr.split("/")[0] : null;
    this.path = null;
    this.dfltFor = null;
    this.reset();
    this.phase = "finding";
  }

  set(phase, cx) {
    if (this.phase === phase) return;
    this.phase = phase;
    cx.notify();
  }

  rebuild() {
    this.conv = new Conversation(this.kind);
    this.conv.feed(this.records);
    // A log read from its start (a new agent's first message makes it) may already hold
    // messages sent from here.
    this.settlePending();
  }

  // A message sent from here is in once the log has it (its typed words, at least: an image
  // path becomes an image, a quote stays in front).
  settlePending() {
    if (!this.conv) return;
    const users = this.conv.items.filter((x) => x.kind === "user");
    // An answer written in the box is in once the log has it as an answer.
    if (this.replied?.length) this.replied = this.replied.filter((r) => !users.some((u) => u.answer && (u.at ?? 0) >= r.at - 5000 && norm(u.text).includes(norm(r.text))));
    // The person's words that came wrapped as another machine's process's message (a send that named its caller):
    // theirs, as sent from here (core/chat-view.js ownWords).
    for (const u of users) if (this.own?.has(u.id)) delete u.from;
    if (!this.pending?.length) return;
    const matches = (u, p) => (u.at ?? 0) >= p.at - 5000 &&
      (same(u.text, p.sent) || (p.match && norm(u.text).includes(p.match)) || (!p.match && u.images));
    for (const id of ownWords(users, this.pending, matches)) {
      (this.own ??= new Set()).add(id);
      delete users.find((u) => u.id === id).from;
    }
    this.pending = this.pending.filter((p) => !users.some((u) => matches(u, p)));
  }

  // The newest page first; after that, what the log gained since.
  async pull(cx) {
    if (!this.path) return;
    const path = this.path;
    if (this.start === null) {
      const r = await this.log(["page", path, "999999999999999", String(PAGE)]);
      if (path !== this.path) return;
      if (r.stdout.startsWith("missing")) { this.path = null; return; }
      const { head, records: recs } = records(r.stdout);
      if (head[0] !== "P") return;
      this.start = Number(head[1]);
      this.end = Number(head[2]);
      this.records = recs;
      this.rebuild();
      this.stick = true;
      this.phase = "ready";
      this.frameNotify.schedule(cx, this);
      return;
    }
    const r = await this.log(["tail", path, String(this.end)]);
    if (path !== this.path) return;
    if (r.stdout.startsWith("missing")) { this.path = null; return; }
    const { head, records: recs } = records(r.stdout);
    if (head[0] !== "T") return;
    // Shorter than what was read: the file was replaced. Start over from its end.
    if (Number(head[2]) < this.end) { this.reset(); return; }
    this.end = Number(head[3]);
    if (!recs.length) return;
    this.records.push(...recs);
    if (this.records.length > KEEP && !this.loadingEarlier) {
      // Down to three quarters, so the rebuild is now and then, not on every message.
      this.records = this.records.slice(-Math.floor(KEEP * 0.75));
      this.start = this.records[0].off;
      this.rebuild();
    } else this.conv.feed(recs);
    // Your reactions just sent stay shown as sent until the log says the same.
    for (const [id, mine] of this.myReacts) {
      const logged = this.conv.reactions.get(id) ?? [];
      for (const [emoji, on] of mine) if (logged.some((r) => r.by === "you" && r.emoji === emoji) === on) mine.delete(emoji);
      if (!mine.size) this.myReacts.delete(id);
    }
    this.settlePending();
    this.stick = true;
    this.frameNotify.schedule(cx, this);
  }

  // The page before what is shown, when the person reaches the top. The row that was first
  // stays where it was: the list is scrolled back to it once the new rows are in.
  loadEarlier(cx) {
    if (this.loadingEarlier || !this.start || !this.path) return;
    this.loadingEarlier = true;
    const path = this.path, before = this.start;
    const rows = this.rows();
    const first = rows[Math.min(rows.length - 1, Math.max(1, this.range?.start ?? 1))]?.id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await this.log(["page", path, String(before), String(PAGE)]);
        const { head, records: recs } = records(r.stdout);
        if (path !== this.path || this.start !== before || head[0] !== "P") return;
        this.start = Number(head[1]);
        this.records = [...recs, ...this.records];
        this.rebuild();
        this.anchor = first ? { id: first, until: Date.now() + 3000 } : null;
        this.reanchor = true;
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.loadingEarlier = false;
        cx.notify();
      }
    });
  }

  // An opened tools row shows each call's output, read from the log only now.
  loadResults(row, cx) {
    const want = row.steps.filter((s) => s.out !== undefined && !this.results.has(s.id));
    if (!want.length || !this.path) return;
    for (const s of want) this.results.set(s.id, null);
    for (const k of this.results.keys()) { if (this.results.size <= KEEP) break; this.results.delete(k); }
    const offs = [...new Set(want.map((s) => s.out))].slice(0, 40);
    const path = this.path;
    cx.spawn(async (cx) => {
      try {
        const r = await this.log(["results", path, ...offs.map(String)]);
        for (const part of r.stdout.split("\x1e").slice(1)) {
          const nl = part.indexOf("\n");
          const off = Number(part.slice(0, nl));
          const line = part.slice(nl + 1).replace(/\n$/, "");
          for (const s of want) if (s.out === off) this.results.set(s.id, resultText(line, s.id) ?? "");
        }
      } catch {}
      cx.notify();
    });
  }

  async follow(cx) {
    let last = 0;
    for (;;) {
      try {
        if (!this.path || Date.now() - last > 4000) { last = Date.now(); await this.locate(cx); }
        if (this.phase === "ended" && !this.swapping) {
          // A thread stays open on its notice; ✕ closes it.
          if (this.thread) return;
          // A Assistant tab's chat stays: empty again, ready to start the next one.
          if (this.role) { this.addr = null; this.path = null; this.reset(); this.phase = "fresh"; cx.notify(); return; }
          this.closeSelf();
          return;
        }
        await this.pull(cx);
        await this.lookJobs(cx);
        await this.flag();
        // Its own start screen, while it has no session (or a card is still open).
        const k = this.ownTerminal();
        if (k && (starting(k) || openCard(this.addr))) { await this.screens.tick(this.addr, k); this.frameNotify.schedule(cx, this); }
        // The first message hc couldn't hand over (startAgent): once the agent is idle with no screen to answer.
        if (this.firstSend && k?.turn > 0) this.firstSend = null;
        if (this.firstSend && k?.status?.state === "idle" && !openCard(this.addr)) {
          const { text, msg } = this.firstSend;
          this.firstSend = null;
          const sent = await personHc(["send", this.addr, text]).catch(() => null);
          if (sent?.code !== 0) this.firstSend = { text, msg };
        }
        this.alerts(cx);
        this.drainQueue(cx);
        // Dragged to the top with the scrollbar: no wheel said so.
        if (this.start && (this.range?.start ?? 9) <= 1) this.loadEarlier(cx);
        if (this.error) { this.error = null; this.frameNotify.schedule(cx, this); }
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.frameNotify.schedule(cx, this);
      }
      const working = this.status() === "working" || this.pending.length > 0 || starting(this.ownTerminal());
      if (!this.machine && this.path) {
        // Here: wake on the log's folder changing, and look again now and then anyway.
        const dir = this.path.slice(0, this.path.lastIndexOf("/"));
        // One watch at a time: the folder may stay quiet for hours.
        if (this.watching?.dir !== dir) this.watching = { dir, next: watchFolder(dir).finally(() => { this.watching = null; }) };
        await Promise.race([this.watching.next, cx.sleep(4000)]);
      } else {
        await cx.sleep(working ? 1500 : 4000);
      }
    }
  }

  // ---- sending ------------------------------------------------------------------------------

  // Enter: now (while the agent works, it takes it mid-turn). Ctrl+Enter while it
  // works: held, and sent by itself once it is free.
  send(cx, hold = false) {
    // A picked "#space" goes as its mention, which names its target (core/mentions.js).
    const text = mentions.expandTasks(mentions.expand(this.box.value().trim(), this.picked), this.pickedTasks);
    this.picked = [];
    this.pickedTasks = [];
    // Also while the agent asks in its terminal: the words answer it there (deliver()).
    if (!text && !this.files.length) return;
    const reply = this.workReply;
    if (reply && this.files.length) {
      toast({ title: "Reply not sent", body: "Replies accept text only; send attachments in an ordinary chat message.", level: "error" });
      return;
    }
    this.workReply = null;
    const msg = { id: `m${Date.now()}`, text, files: this.files, quote: this.quote, ...(reply ? { reply } : {}) };
    this.box.set_value("");
    // If the textarea still adds Enter's new line after this, take it out again.
    cx.timer.after(30, () => { if (!this.box.value().trim()) this.box.set_value(""); });
    this.files = [];
    this.quote = null;
    this.recall = -1;
    // /model (with or without a name) never reaches the CLI, which would keep it as the default
    // for every later agent: it opens the model picker instead, that model chosen.
    const mm = !msg.files.length && /^\/model(?:\s+(\S+))?\s*$/i.exec(text);
    if (mm) { this.quote = msg.quote; this.modelCommand(mm[1] ?? null, cx); this.saveSoon(cx); cx.notify(); return; }
    if (hold && this.status() === "working") this.queue.push(msg);
    else this.deliver(msg, cx);
    this.saveSoon(cx);
    this.pinned = true;
    this.stick = true;
    cx.notify();
  }

  // Enter (the textarea's submit and the key both say so; once is enough): takes the chosen
  // "/" command while the list shows, else sends (held with Ctrl).
  enter(cx, hold) {
    if (Date.now() - (this.enterAt ?? 0) < 120) return;
    this.enterAt = Date.now();
    const list = this.suggestions();
    if (list.length) {
      const c = list[Math.min(this.slashSel, list.length - 1)];
      if (c.task || c.space) { this.pick(c, cx); const v = this.box.value(); cx.timer.after(30, () => this.box.set_value(v)); return; }
      if (this.box.value().trim() !== `/${c.name}`) { this.pick(c, cx); cx.timer.after(30, () => this.box.set_value(`/${c.name} `)); return; }
    }
    this.send(cx, hold);
  }

  // A held message goes once the agent stops working (and isn't asking something).
  drainQueue(cx) {
    if (!this.queue.length || this.phase !== "ready") return;
    const st = this.status();
    if (st === "working" || st === "blocked" || this.asks.length || openCard(this.addr) || this.pending.some((p) => !p.failed && !p.late)) return;
    const msg = this.queue.shift();
    if (msg.raw) personHc(["send", this.addr, msg.text]);
    else this.deliver(msg, cx);
    this.saveSoon(cx);
    cx.notify();
  }

  deliverWorkReply(msg, cx) {
    // A Reply is the Task's context plus the person's words, and it goes to the agent in this pane
    // like any other message — that is the whole point of it. The ledger fact is recorded beside
    // it, without a judgment of its own: the Assistant in this pane judges and commits its own
    // result, so nothing here waits on a second Assistant run (or trips a 30 s budget).
    const reply = msg.reply;
    const sent = this.deliver({ ...msg, reply: null }, cx);
    // Only an answer to a pending Request is a ledger fact: it is what ends the Request and closes
    // its lane. Steering a Task is a conversation with the Assistant, whose own committed result
    // is the record — nothing is written for it here.
    if (!reply.request_id) return sent;
    cx.spawn(async (cx) => {
      const payload = { turn_id: reply.turn_id, message: msg.text, record_only: true };
      if (reply.space) payload.space = reply.space;
      if (reply.request_id) payload.request_id = reply.request_id;
      if (reply.task_ref) payload.task_ref = reply.task_ref;
      if (reply.receipt_ref) payload.receipt_ref = reply.receipt_ref;
      if (reply.option) payload.option = reply.option;
      try {
        await apiClient().reply(payload);
      } catch (error) {
        // The words are already with the agent; only the record failed, so say that instead of
        // marking the message unsent.
        this.note = { id: `note-${msg.id}`, text: `Reply sent, but recording it failed: ${String(error?.message ?? error).slice(0, 120)}` };
      }
      cx.notify();
    });
    return sent;
  }

  deliver(msg, cx) {
    if (msg.reply) return this.deliverWorkReply(msg, cx);
    // /model never reaches the CLI by any way in (held, or sent by another mod): send() says why.
    const mm = !msg.files?.length && /^\/model(?:\s+(\S+))?\s*$/i.exec(msg.text ?? "");
    if (mm) { this.modelCommand(mm[1] ?? null, cx); return true; }
    if (this.phase === "fresh") return this.startAgent(msg, cx);
    // The CLI shows its own start screen (a card here): typed words could pick one of its
    // choices, so they wait until it is answered (drainQueue()).
    if (openCard(this.addr)) { this.queue.push(msg); return true; }
    // A card asks (a question, a permission, a plan): ordinary typed words answer it, as typing
    // in the CLI would.
    if (this.asks.length && msg.text && !msg.files?.length) {
      this.replied = [...this.replied.slice(-20), { id: msg.id, text: msg.text, at: Date.now() }];
      this.cards.replyWith(this.asks[0], msg.text, cx);
      return true;
    }
    // Herdr tag lines before the words: the message it replies to, the tasks it mentions.
    const body = messageBody({ text: msg.text, quote: msg.quote?.text ?? null, tags: this.taskTags(msg.text) });
    const p = { id: `pending-${msg.id}`, text: msg.text, replyTo: msg.quote ? excerpt(msg.quote.text, 80) : null, files: msg.files.filter((f) => !f.image).map((f) => f.name),
      paths: msg.files.filter((f) => f.image).map((f) => f.path), at: Date.now(), sent: body,
      match: norm(msg.text).slice(0, 60) || null, msg };
    this.pending.push(p);
    const menu = msg.files.length ? null : slash.opensMenu(this.kind, msg.text);
    if (menu) this.note = { id: `note-${msg.id}`, text: `/${menu} opens a menu in the terminal. Switching to it.` };
    cx.spawn(async (cx) => {
      let r;
      try {
        const paths = await attach.deliver(msg.files, this.addr, this.machine);
        p.sent = [body, ...paths].filter(Boolean).join("\n\n");
        // (a message with pictures: its Enter again if Claude Code lost it, sendTyped(); one that stayed in its box
        // last time gets only its Enter now, never typed twice)
        r = await sendTyped(this.sendIo(cx), this.addr, this.kind, p.sent, SETTLE, !!msg.stuck);
        msg.stuck = !!r.stuck;
        // An ordinary message can dismiss the CLI's own dialog and reply instead.
        if (r.code !== 0 && refusal(r).kind === "blocked" && AGENT_KEYS.includes(this.kind)) r = await this.replyInstead(p.sent, cx);
      } catch (e) {
        r = { code: 1, stderr: String(e?.message ?? e) };
      }
      // Kept as a bubble that sends again when pressed (clickRow), so nothing is lost.
      if (r.code !== 0) {
        p.failed = refusal(r).message;
        cx.notify();
        return;
      }
      // In the agent's terminal now: it's sent. The log has it only once taken, so it shows as
      // sent from here.
      p.delivered = true;
      cx.notify();
      // Mid-turn, Claude Code holds a typed message until its turn ends ("ctrl+enter to send
      // now"): send it now, so the agent takes it at once (it steers).
      if (this.kind === "claude") await this.steerNow(cx);
      if (menu) {
        // A command with its own menu: show it where it works, the terminal.
        await cx.sleep(900);
        this.pending = this.pending.filter((x) => x !== p);
        this.note = null;
        this.toTerminal();
        return;
      }
      // Not in the log after a while, with the agent no longer busy: say so, and keep it until it shows up.
      for (let i = 0; i < 60 && this.pending.includes(p) && !p.failed; i++) {
        await cx.sleep(i ? 5000 : 20000);
        if (this.status() !== "working") { p.late = true; cx.notify(); break; }
      }
    });
    return true;
  }

  // The agent waits on its own dialog in the terminal (a question, a permission): Esc closes it
  // (Claude Code hears the person declined it; Codex stops), then the words go as a message,
  // once it takes typing again.
  replyInstead(text, cx) {
    return replyInstead(this.sendIo(cx), this.addr, text);
  }

  // What core/send.js needs from here: hc, a sleep, the agent's status now.
  sendIo(cx) {
    return { hc: personHc, sleep: (ms) => cx.sleep(ms), status: () => this.status() };
  }

  // A message that didn't go, pressed: it goes again.
  retry(p, cx) {
    this.pending = this.pending.filter((x) => x !== p);
    this.deliver(p.msg, cx);
  }

  // Claude Code's "send now" for a message it queued while working: Ctrl+Enter, only when its
  // screen offers it (pressed on an empty prompt it would do something else).
  steerNow(cx) {
    return steerNow(this.sendIo(cx), this.addr);
  }

  // A queued line's row (pendingRows()): its own key, so a press on it is Send now.
  queuedLine(of) {
    return { kind: "queued", id: `qn:${of}` };
  }

  // Send now on a message in Claude Code's own queue (#662): one its screen didn't offer Ctrl+Enter for in time
  // (steerNow() after a send gives up after about a second) waits there until its turn ends. Pressed again here.
  sendQueuedNow(cx) {
    this.steering = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const ok = await this.steerNow(cx).catch(() => false);
      this.steering = ok ? null : WORDS.notNow;
      cx.notify();
      if (!ok) { await cx.sleep(4000); this.steering = null; cx.notify(); }
    });
  }

  // A held message sent at once (the agent takes it mid-turn).
  sendQueued(msg, cx) {
    this.queue = this.queue.filter((m) => m !== msg);
    if (msg.raw) personHc(["send", this.addr, msg.text]);
    else this.deliver(msg, cx);
    this.saveSoon(cx);
  }

  // Stop: the CLI's own interrupt. The working line says "Stopping…" until it is idle.
  stop(cx) {
    if (this.status() !== "working") return;
    this.stopping = true;
    hc(["interrupt", this.addr]);
    cx.notify();
  }

  // A held message back into the box, to change it before it goes.
  editQueued(msg, cx) {
    this.queue = this.queue.filter((m) => m !== msg);
    const now = this.box.value().trim();
    this.box.set_value(now ? `${msg.text}\n\n${now}` : msg.text);
    this.addFiles(msg.files);
    if (msg.quote && !this.quote) this.quote = msg.quote;
    this.box.focus();
    this.saveSoon(cx);
  }

  // Up in an empty box (or one showing a recalled message): the previous message again.
  recallStep(dir) {
    const mine = [...(this.conv?.items ?? []).filter((x) => x.kind === "user" && x.text && !x.from).map((x) => x.text), ...this.pending.map((p) => p.text)];
    const list = [...new Set(mine.reverse())];
    if (!list.length) return false;
    const next = this.recall + dir;
    if (next < -1 || next >= list.length) return true;
    this.recall = next;
    this.recalled = next < 0 ? "" : list[next];
    this.box.set_value(this.recalled);
    return true;
  }

  // ---- slash commands -----------------------------------------------------------------------

  suggestions() {
    // Enter's new line may already be in the box when the submit comes.
    const v = this.box.value().replace(/\n+$/, "");
    if (this.slashOff === v) return [];
    // "#" at the end: the spaces this agent reaches (a pick names one for it).
    const h = mentions.typing(v);
    if (h !== null) {
      const sp = mentions.match(this.reach?.spaces ?? [], h.toLowerCase()).map((x) => ({ space: x, name: `#${x.name}`, about: x.route ? x.machine : "This machine", key: `space-${x.id}` }));
      if (sp.length) return sp;
    }
    // "@" at the end: the tasks on this agent's machine (collie), by ID or title; a pick names
    // the exact one (its folder when not this one's).
    const at = mentions.typingTask(v);
    if (at !== null) {
      const tk = mentions.matchTasks(this.mentionableTasks().map((x) => ({ ref: taskRef(x), title: x.title, status: SECTION_DOT[x.status ?? x.state] ?? x.state, at: x.ready_at ?? x.started_at ?? 0, x })), at, 8)
        .map(({ x }) => ({ task: x, name: `@${taskRef(x)}`, about: x.title, state: x.status_text ?? x.state, key: `task-${x.folder}-${taskRef(x)}` }));
      if (tk.length) return tk;
    }
    const w = slash.typing(v);
    if (w === null || !this.cmds.length) return [];
    return slash.match(this.cmds, w);
  }

  pick(c, cx) {
    if (c.space) {
      const next = mentions.pickInto(this.box.value(), c.space);
      this.picked = [...this.picked.filter((x) => x.name !== c.space.name), c.space];
      this.box.set_value(next);
      this.slashOff = next.replace(/\n+$/, "");
    } else if (c.task) {
      const own = (this.t?.foreground?.cwd ?? this.t?.cwd) === c.task.folder;
      const t = { ref: taskRef(c.task), route: "", folder: own ? "" : c.task.folder ?? "" };
      const next = mentions.pickTaskInto(this.box.value(), t);
      this.pickedTasks = [...this.pickedTasks.filter((x) => x.ref !== t.ref), t];
      this.box.set_value(next);
      this.slashOff = next.replace(/\n+$/, "");
    } else {
      this.box.set_value(`/${c.name} `);
      this.slashOff = `/${c.name} `;
    }
    this.box.focus();
    cx.notify();
  }

  // ---- a chat with no agent yet (Assistant tab) --------------------------------------------

  // This slot's live agent, if one was started.
  slotAgent() {
    return terminals().find((x) => x.state === "live" && x.labels?.[LABELS.chatSlot] === this.slot)?.address ?? null;
  }

  // An empty slot chat whose agent is running after all: follow it, as if found at the start.
  adoptSlot(cx) {
    if (this.addr || this.phase !== "fresh") return;
    // Messages that waited for their machine (startAgent): once it's back, they start it as one.
    const waited = this.pending.filter((p) => p.waiting);
    if (waited.length && online(waited[0].machine)) {
      this.pending = this.pending.filter((p) => !p.waiting);
      const [first, ...rest] = waited.map((p) => p.msg);
      this.startAgent({ ...first, text: [first, ...rest].map((m) => m.text).join("\n\n"), files: [first, ...rest].flatMap((m) => m.files) }, cx);
      return;
    }
    const a = this.slotAgent();
    if (!a) return;
    this.addr = a;
    this.machine = a.includes("/") ? a.split("/")[0] : null;
    this.path = null;
    this.reset();
    this.phase = "finding";
    cx.spawn(async (cx) => this.follow(cx));
    if (!this.machine) cx.spawn(async (cx) => this.watchAsks(cx));
    cx.notify();
  }

  // This chat's pane and tab, from mods/assistant's record (shared "assistant.slots"); else
  // the only chat pane in its tab without an agent.
  slotRec() {
    return shared("assistant.slots")?.[this.slot] ?? null;
  }
  slotPane() {
    const rec = this.slotRec();
    if (rec?.pane && panes().some((p) => p.pane === rec.pane)) return rec.pane;
    const taken = new Set(terminals().filter((k) => k.state === "live").map((k) => k.labels?.[LABELS.chat]).filter(Boolean));
    const tab = rec?.tab ?? focused()?.tab;
    const free = panes().filter((p) => p.mod === "collie-chat" && p.tab === tab && !taken.has(p.pane));
    return free.length === 1 ? free[0].pane : null;
  }

  // The first message starts the agent (its template), parked behind this chat, with the
  // message as its task; then the chat follows it as usual.
  startAgent(msg, cx, thenTerminal = false) {
    const pane = this.slotPane();
    if (!pane) { toast({ title: "Couldn't start the Assistant", body: "This chat hasn't found its pane. Try again in a moment.", level: "error" }); return false; }
    const rec = this.slotRec();
    const space = spaces().find((x) => x.id === (props()?.space ?? rec?.space));
    const machine = space?.machine ?? null;
    const folder = props()?.folder ?? rec?.folder ?? space?.folder ?? null;
    // The Assistant chat starts from the same system role prompt the service uses.
    const template = props()?.template ?? this.role ?? "assistant";
    // No message (the header's Terminal): the template alone.
    const reply = msg?.quote ? `<hc reply-to="${excerpt(msg.quote.text, 80)}"/>\n` : "";
    // Files here go as their paths; on another machine they follow once it runs (hc put needs it).
    const local = machine || !msg ? [] : msg.files.map((f) => f.path);
    const task = msg ? [reply + msg.text, ...local].filter(Boolean).join("\n\n") : "";
    const p = msg ? { id: `pending-${msg.id}`, text: msg.text, replyTo: msg.quote ? excerpt(msg.quote.text, 80) : null, files: msg.files.filter((f) => !f.image).map((f) => f.name),
      paths: msg.files.filter((f) => f.image).map((f) => f.path), at: Date.now(), sent: task, match: norm(msg.text).slice(0, 60) || null } : { failed: null };
    if (msg) this.pending.push(p);
    // Its machine offline: said plainly under the message, which starts it once the machine is
    // back (adoptSlot); nothing is lost meanwhile.
    if (machine && !online(machine)) {
      if (msg) Object.assign(p, { waiting: WORDS.offline(machine), machine, msg });
      else toast({ title: `${machine} is offline`, body: "Its Assistant starts when it's back." });
      cx.notify();
      return true;
    }
    this.phase = "starting";
    cx.notify();
    cx.spawn(async (cx) => {
      // Chosen settings (the New space dialog, props.settings): the template's words with that
      // agent and its flags, as a one-off template (as collie assistant restart does), written beside the
      // template on the machine it runs on. There, an agent that isn't installed leaves the
      // template's own command (what that machine's sync put there).
      // Every start goes through a one-off (SHEP-86): its command first clears a parent Claude Code
      // session's markers the holder may carry (core/clean-env.js), then execs the agent: hc runs a
      // template's command under sh -c, and where sh is dash (Debian, Ubuntu) the shell would stay
      // the terminal's program, so the chat wouldn't know its CLI.
      let launch = template, oneOff = null, words = "";
      const st = this.choice?.sel ?? props()?.settings;
      const on = machine ? { on: machine } : {};
      const there = !machine || !st?.agent ? true : (await knownAgents(on).catch(() => []))
        .some((a) => (a.key === st.agent || (a.run ?? [])[0] === st.agent) && a.installed !== false);
      {
        const q = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, "'\\''")}'`);
        const b64 = (a) => typeof Buffer !== "undefined"
          ? Buffer.from(String(a), "utf8").toString("base64")
          : btoa(unescape(encodeURIComponent(String(a))));
        const base = SYSTEM_ROLES.has(template) ? RUNTIME_TEMPLATES : TEMPLATE;
        const src = (await exec("sh", ["-c", base + 'cat "$dir/$1.md"', "x", template], on).catch(() => null))?.stdout ?? "";
        const head = /^---\n([\s\S]*?)\n---\n?/.exec(src);
        const rawBody = head ? src.slice(head[0].length) : src;
        // The CLI skill is part of the Assistant's runtime contract. Load it here, not by
        // asking the agent to open a path from its prompt.
        const skillSrc = (await exec("sh", ["-c", 'cat "$HOME/.config/collie/skills/cli/SKILL.md"'], on).catch(() => null))?.stdout ?? "";
        const skillBody = skillSrc.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
        const body = [rawBody.trim(), skillBody].filter(Boolean).join("\n\n");
        const own = /^command:[ \t]*(.+)$/m.exec(head?.[1] ?? "")?.[1]?.trim();
        const cmd0 = st?.agent && there ? agent.argvFor(st, { agent: null, argv: [] }).argv.map(q).join(" ") : own;
        let cmd = cmd0;
        if (body.trim() && cmd) {
          words = body.trim();
          oneOff = `herdr-${template}-${Date.now().toString(36)}`;
          // Claude takes the role template as its system prompt, not as the first chat message. Encode
          // it in the one-line template command: no temporary system-prompt file, no multiline YAML.
          if (/(^|\s)claude(?:\s|$)/.test(cmd) && !/--(?:append-)?system-prompt/.test(cmd)) {
            cmd = `${cmd} --append-system-prompt "$(printf %s '${b64(words)}' | base64 -d)"`;
            words = "";
          }
          const file = `---\nname: ${oneOff}\ndescription: A one-off ${template} start with chosen settings (mods/collie-chat), removed after use.\ncommand: ${cleanCommand(cmd)}\n---\n${words}`;
          await exec("sh", ["-c", TEMPLATE + 'printf "%s" "$2" > "$dir/$1.md"', "x", oneOff, file], on);
          launch = oneOff;
        }
      }
      const args = ["run", "--bg", "--json", "--no-parent", "--keep", ...(machine ? ["--on", machine] : []), ...(folder ? ["--cwd", folder] : []),
        "--label", `herdr.chat=${pane}`, "--label", `herdr.chat.slot=${this.slot}`, "--label", `herdr.chat.origin=slot:${this.slot}`,
        "--label", `herdr.role=${this.role}`,
        ...(space ? ["--label", `herdr.assistant.space=${String(space.id).split("/").pop()}`] : []),
        ...(rec?.tab ? ["--label", `herdr.assistant.tab=${String(rec.tab).split("/").pop()}`] : []),
        launch, ...(task ? [task] : [])];
      const r = await hc(args).catch((e) => ({ code: 1, stderr: String(e?.message ?? e), stdout: "" }));
      if (oneOff) exec("sh", ["-c", TEMPLATE + 'rm -f "$dir/$1.md"', "x", oneOff], on);
      let out = {};
      try { out = JSON.parse(r.stdout || "{}"); } catch {}
      // hc waits to hand the agent its first message and gives up while the CLI shows a screen of
      // its own (trust this folder, in a new folder on another machine): hc took too long, but the
      // agent runs. Then this chat sends the template's words and the task itself once the agent is
      // idle past that screen (follow()), so the Assistant never starts without its instructions.
      const late = (r.code !== 0 || !out.address) && this.slotAgent();
      if (late) out = { address: late, first_message: { sent: false } };
      if (out.address && out.first_message?.sent === false && (words || task)) this.firstSend = { text: [words, task].filter(Boolean).join("\n\n"), msg };
      if (r.code !== 0 && !late || !out.address) {
        p.failed = (r.stderr || r.stdout || "It didn't start.").trim();
        if (!msg) toast({ title: `The ${this.role === "assistant" ? "Assistant" : this.role} didn't start`, body: p.failed, level: "error" });
        this.phase = "fresh";
        cx.notify();
        return;
      }
      // Remember what the person asked: the agent's first message is the template's words with it.
      if (msg) {
        this.firstTask = msg.text;
        fs.mkdir(`${appHome()}/data/chat-first`, { recursive: true }).then(() => fs.writeFile(this.firstFile, msg.text)).catch(() => {});
      }
      this.addr = machine && !out.address.includes("/") ? `${machine}/${out.address}` : out.address;
      this.machine = this.addr.includes("/") ? this.addr.split("/")[0] : null;
      await this.flag();
      this.phase = "finding";
      this.wasFocused = false;
      if (machine && msg?.files.length) {
        // On another machine: the files once the agent runs there.
        cx.spawn(async () => { const paths = await attach.deliver(msg.files, this.addr, this.machine).catch(() => []); if (paths.length) await personHc(["send", this.addr, paths.join("\n")]); });
      }
      cx.spawn(async (cx) => this.follow(cx));
      if (!this.machine) cx.spawn(async (cx) => this.watchAsks(cx));
      cx.notify();
      // From the header's Terminal: show its terminal once it runs (the usual Chat → Terminal).
      if (thenTerminal) {
        for (let i = 0; i < 40 && terminals().find((k) => k.address === this.addr)?.state !== "live"; i++) await cx.sleep(250);
        this.toTerminal();
      }
    });
    return true;
  }

  // Before the first message: what the agent will start on (the model button in the box), from
  // props.settings (Shepherdr settings, given when its tab opened), else the CLI's own default.
  // A pick there just changes it: nothing runs yet, so nothing is lost. Kept per slot, so a
  // reload keeps it. On another machine, what is installed there.
  loadChoice(cx) {
    const space = spaces().find((x) => x.id === (props()?.space ?? this.slotRec()?.space));
    if (this.choice) return;
    this.choice = { sel: null, data: null };
    cx.spawn(async (cx) => {
      try {
        const data = await choices.loadChoices(space?.machine ?? null);
        let kept = null;
        try { kept = JSON.parse(localStorage.getItem(`choice:${this.slot}`) ?? "null"); } catch {}
        const st = kept?.agent ? kept : props()?.settings;
        const sel = st?.agent && data.menus[st.agent] ? { perm: data.permDefault[st.agent], effort: null, fast: false, ...st } : { ...data.defaults };
        this.choice = { sel, data, key: this.choice.key };
      } catch { this.choice = null; }
      cx.notify();
    });
  }

  get firstFile() { return `${appHome()}/data/chat-first/${safe(this.slot ?? this.originKey)}.txt`; }

  // What the person asked when this chat started its agent (firstFile), also when the chat was
  // opened again by the agent's address after a reload (no slot here: the agent's labels name it,
  // #592). Read again only when the names it could be under change.
  loadFirst(cx, labels) {
    const keys = firstKeys({ slot: this.slot, labels, origin: this.originKey, addr: this.addr });
    const sig = keys.join("|");
    if (!keys.length || this.firstFor === sig) return;
    this.firstFor = sig;
    cx.spawn(async (cx) => {
      for (const k of keys) {
        const text = await fs.readFile(`${appHome()}/data/chat-first/${safe(k)}.txt`, "utf8").catch(() => null);
        if (text) { this.firstTask = text; cx.notify(); return; }
      }
    });
  }

  // The empty state: what to do, and what the assistant does.
  fresh(t) {
    const starting = this.phase === "starting";
    return v_flex().flex_1().min_h(0).items_center().justify_center().px(24).gap(6)
      .child(div().text_size(TEXT.title).font_medium().text_color(t.foreground).child(starting ? WORDS.startingAssistant : WORDS.emptyTitle))
      .child(div().max_w(380).text_center().text_size(TEXT.label).text_color(t.dim)
        .child(WORDS.emptyBody));
  }

  // ---- find (Ctrl+F) ----------------------------------------------------------------------------

  openFind(cx) {
    this.finding = true;
    this.findJump = true;
    cx.timer.after(0, () => this.findBox.focus());
    cx.notify();
  }

  closeFind(cx) {
    this.finding = false;
    this.box.focus();
    cx.notify();
  }

  findQuery() {
    return this.finding ? this.findBox.value().trim() : "";
  }

  // Every match in the loaded conversation: [{ index (row), id, n (matches in it) }].
  findMatches(rows) {
    const q = this.findQuery().toLowerCase();
    if (!q) return [];
    const out = [];
    rows.forEach((r, index) => {
      const text = (["user", "agent", "pending", "brief"].includes(r.kind) ? r.text : r.kind === "code" ? r.code : null) ?? "";
      let n = 0, at = 0;
      const low = text.toLowerCase();
      while ((at = low.indexOf(q, at)) >= 0) { n++; at += q.length; }
      if (n) out.push({ index, id: r.id, n });
    });
    return out;
  }

  // The match `findIdx` (counted over all matches): its row.
  findRow(matches) {
    let k = this.findIdx;
    for (const m of matches) { if (k < m.n) return m; k -= m.n; }
    return matches[matches.length - 1] ?? null;
  }

  findStep(d, rows, cx) {
    const matches = this.findMatches(rows);
    const total = matches.reduce((n, m) => n + m.n, 0);
    if (!total) return;
    this.findIdx = (this.findIdx + d + total) % total;
    this.findJump = true;
    cx.notify();
  }

  // Matched words in bold, outside code (for the message's markdown).
  findMark(text) {
    const q = this.findQuery();
    if (!q || /[*_`\[\]\\]/.test(q)) return text;
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    return String(text).split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, i) => (i % 2 ? part : part.replace(re, (m) => `**${m}**`))).join("");
  }

  // The find bar: the box, how many, up and down, earlier messages, close.
  findBar(t, rows) {
    const matches = this.findMatches(rows);
    const total = matches.reduce((n, m) => n + m.n, 0);
    const q = this.findQuery();
    const count = !q ? "" : total ? `${Math.min(this.findIdx, total - 1) + 1} of ${total}` : WORDS.noMatches;
    const icon = (id, path, fn) => div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); cx.notify(); })
      .child(svg(path).size(14));
    const take = (fn) => (_e, cx) => { fn(cx); cx.stop_propagation(); cx.notify(); };
    return h_flex().id("chat-find").flex_none().w_full().h(40).px(12).gap(8).items_center().border_b(1).border_color(t.border).bg(t.background)
      .key_context("chat_find")
      .on_action("chat_find_close", take((cx) => this.closeFind(cx)))
      .on_action("chat_find_next", take((cx) => this.findStep(1, rows, cx)))
      .on_action("chat_find_prev", take((cx) => this.findStep(-1, rows, cx)))
      .child(svg("mods/collie-chat/search.svg").size(14).flex_none().text_color(t.dim))
      .child(Input.new(this.findBox).flex_1().text_size(13).text_color(t.foreground))
      .child(div().flex_none().font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5).text_color(t.dim).child(count))
      .when(Boolean(this.start), (el) => el.child(h_flex().id("find-earlier").h(22).px(8).flex_none().items_center().rounded(6).cursor_pointer()
        .text_size(12).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); this.loadEarlier(cx); })
        .child(this.loadingEarlier ? "Loading…" : WORDS.searchEarlier)))
      .child(icon("find-prev", "mods/collie-chat/chevron-up.svg", (cx) => this.findStep(-1, rows, cx)))
      .child(icon("find-next", "mods/collie-chat/chevron-down.svg", (cx) => this.findStep(1, rows, cx)))
      .child(icon("find-x", "mods/collie-chat/x.svg", (cx) => this.closeFind(cx)));
  }

  // ---- spaces (#shop) -------------------------------------------------------------------------

  // The spaces the agent's machine reaches, from its collie reach map (what tell-assistant
  // follows); none there yet: the spaces on its own machine.
  async loadReach() {
    const r = await exec("sh", ["-c", mentions.REACH_FILE], { on: this.machine }).catch(() => null);
    let graph = null;
    try { graph = JSON.parse(r?.stdout || "null")?.graph ?? null; } catch {}
    const here = graph ? null : (spaces() ?? []).filter((x) => (x.machine ?? null) === (this.machine ?? null))
      .map((x) => ({ id: String(x.id).split("/").pop(), name: x.name, route: "", machine: this.machine ?? "", target: String(x.id).split("/").pop(), assistant: false }));
    this.reach = { from: graph?.core?.name ?? this.machine, spaces: graph ? mentions.reachable(graph) : here };
  }

  // A message's words with each #-mention in plain markdown: its name and machine, and "out of
  // reach" when this agent can't reach that space.
  mentionsIn(text) {
    if (!mentions.hasMention(text)) return text;
    const ids = this.reach ? new Set(this.reach.spaces.map((x) => x.id)) : null;
    const by = new Map((this.reach?.spaces ?? []).map((x) => [x.id, x.machine]));
    const title = (m) => this.mentionableTasks().find((x) => taskRef(x) === m.ref && (!m.folder || x.folder === m.folder))?.title;
    return mentions.plain(text, ids, (m) => by.get(m.id), title);
  }

  // The tasks "@" lists: this folder's, then (an Assistant's) every folder's on its machine.
  mentionableTasks() {
    const seen = new Set(), out = [];
    for (const x of [...(this.tasks ?? []), ...(this.spaceTasks ?? [])]) {
      const k = `${x.folder}|${taskRef(x)}`;
      if (x.ref && !seen.has(k)) { seen.add(k); out.push(x); }
    }
    return out;
  }

  // ---- tasks (#4) -----------------------------------------------------------------------------

  // This folder's tasks, where the agent works (collie; on its machine for a remote agent).
  // Archived ones too (list leaves them out unless --archived): a mention still finds them.
  async loadTasks() {
    const folder = this.t?.foreground?.cwd ?? this.t?.cwd;
    if (!folder) return;
    const args = [...(this.machine ? ["--on", this.machine] : []), "list", "--json", "--folder", folder];
    try {
      const d = await apiClient().task(args).catch(() => ({}));
      this.tasks = (d.tasks ?? []).map((x) => ({ ...x, folder: d.folder }));
    } catch {
      // a list that isn't JSON leaves the last known tasks in place
    }
  }

  // The tasks a message mentions: by their id (HAT-1, from collie's `ref`) or as #4.
  mentioned(text) {
    const t = String(text ?? "");
    // Every message asks on every render: kept per text until the task list changes (HERD-94).
    if (this.mentionsOf !== this.tasks) { this.mentionsOf = this.tasks; this.mentions = new Map(); }
    const known = this.mentions.get(t);
    if (known) return known;
    // core/send.js: the same matching as the web app's
    const found = mentionedIn(t, this.tasks);
    if (this.mentions.size > 1000) this.mentions.clear();
    this.mentions.set(t, found);
    return found;
  }

  // One tag line per task the message mentions, for the agent: what it is and where.
  taskTags(text) {
    return this.mentioned(text).map((x) => taskTag(x, taskRef(x))).join("");
  }

  // ---- task news (an Assistant's chat) --------------------------------------------------------
  // As other news (DECISIONS, Task news): each thing that happens to one of the space's tasks is
  // one slim line in the timeline at its moment (started, needs you, ready, done, ...), never
  // rewritten after. A worker's ask is answered on its card, just under its needs-you line.

  // The space whose Assistant this chat is (its assistant's label), else null: a worker's
  // thread or any other agent shows no task rows.
  assistant() {
    const l = this.t?.labels ?? {};
    if (this.thread || (l[LABELS.role] !== "assistant" && this.role !== "assistant")) return null;
    return l[LABELS.assistantSpace] ?? l[LABELS.space] ?? this.slotRec()?.space ?? null;
  }

  // Every folder's tasks on its machine (collie task list --all): a space's tasks can be in any
  // folder, not only where its Assistant runs. Polled every 8 s, so the answer comes hashed: an
  // unchanged list writes a short line instead of the whole JSON (see bin/collie printHashed).
  async loadSpaceTasks() {
    const argv = ["list", ...(this.machine ? ["--on", this.machine] : []), "--all", "--json"];
    const answer = await apiClient().taskChanged(argv, this.spaceTasksHash).catch(() => null);
    if (!answer || answer.unchanged) return;
    const d = answer.data;
    if (!Array.isArray(d)) return;
    this.spaceTasks = d.flatMap((g) => (g.tasks ?? []).map((x) => ({ ...x, folder: g.folder })));
    this.spaceTasksHash = answer.hash ?? this.spaceTasksHash;
  }

  taskSig() {
    return (this.spaceTasks ?? []).map((x) => JSON.stringify([x.ref, x.status, x.why, x.title, x.summary, x.started_at, x.ready_at, x.done_at, x.live, x.report])).join("|");
  }

  // The lines: { inline: news item id → its row, extra: [{ at, row }] }. Herdr's news to the
  // Assistant (its <herdr-news> lines, log.js) says needs you, ready, done, failed and gone quiet;
  // a start is the task's `started`; a ready or done the news never said here (before this
  // session's log, or not sent) is the task's own ready_at / done_at.
  newsLines(items) {
    const space = this.assistant();
    const inline = new Map(), extra = [];
    if (!space) return { inline, extra };
    const sig = [space, this.spaceTasks, items, items.length, items[items.length - 1]?.id, this.start];
    if (this.newsMemo?.sig.every((v, i) => v === sig[i])) return this.newsMemo.out;
    const tasks = new Map();
    for (const x of this.spaceTasks ?? []) if ((x.space ?? x.queue?.space) === space && x.ref && !tasks.has(x.ref)) tasks.set(x.ref, x);
    const all = [];
    for (const [ref, x] of tasks) {
      if (Number.isFinite(x.started_at)) all.push({ id: `item:${ref}:started:${x.started_at}`, at: x.started_at, ref, event: "started", text: "", made: true });
      if (Number.isFinite(x.ready_at)) all.push({ id: `item:${ref}:ready:${x.ready_at}`, at: x.ready_at, ref, event: "ready", text: "", made: true });
      if (Number.isFinite(x.done_at)) all.push({ id: `item:${ref}:done:${x.done_at}`, at: x.done_at, ref, event: "done", text: "", made: true });
    }
    all.sort((a, b) => a.at - b.at);
    const order = [], ordered = new Set();
    for (const e of all) {
      const x = tasks.get(e.ref);
      if (!ordered.has(e.ref)) { ordered.add(e.ref); order.push(e.ref); }
      const row = { kind: "tasknews", id: e.id, ref: e.ref, task: x ?? null, taskId: x?.id ?? null, folder: x?.folder ?? null, title: x?.title ?? "",
        ...newsWords(e, x) };
      extra.push({ at: e.at, row });
    }
    this.taskOrder = order;
    this.newsMemo = { sig, out: { inline, extra } };
    return { inline, extra };
  }

  // A news line's words: core/chat-view.js newsWords(), as the web app's chat has them.

  // A task chip, or a news line: Collie's Inbox Detail for that task (its item view).
  // k: the task itself, when known (ids repeat across folders).
  openTask(id, k = null, cx = null) {
    const task = k ?? this.mentionableTasks().find((x) => x.id === id || taskRef(x) === String(id));
    if (!task) { openInbox(); return; }
    const ref = taskRef(task);
    if (!ref) { openInbox(); return; }
    const space = task.space ?? focused()?.space ?? spaces().find((s) => s.active)?.id ?? null;
    const owner = spaces().find((s) => s.id === space);
    if (owner && !owner.active) run("space.select", { id: space });
    const target = { ...task, ref };
    const work = {
      id: ref, task_ref: ref, title: task.title ?? ref, why: task.why ?? null,
      space, task, playbook: task.playbook ?? null, request_id: null,
    };
    setShared("collie.item", { work, target, receipt: null, space, at: Date.now() });
    setShared("collie.item.agent", null);
    setShared("tasks.thread.receipt", null);
    run("layout.select", { stack: "panel-body", child: "collie" });
    run("layout.select", { stack: "collie", child: "collie-item" });
    run("layout.select", { stack: "collie-item-body", child: "collie-item-detail" });
    run("layout.show", { id: "panel" });
    cx?.notify?.();
  }

  // A pane, wherever it is: its space and tab shown, then the pane focused.
  revealPane(pane) {
    const p = panes().find((x) => x.pane === pane);
    if (!p) return;
    const s = spaces().find((x) => x.tabs.some((t) => t.id === p.tab));
    if (s && !s.active) run("space.select", { id: s.id });
    run("tab.select", { id: p.tab });
    run("pane.focus", { pane });
  }

  // A reply's reference was clicked: the message it answers, scrolled to and lit up a moment
  // (the light fades natively: one flip of its target, no timer driving frames).
  goTo(to, before, rows) {
    const i = rows.findIndex((r) => r.id === before);
    const target = [...rows.slice(0, i < 0 ? rows.length : i)].reverse().find((r) => (r.kind === "user" || r.kind === "agent") && r.text && names(r.text, String(to).slice(0, 60)));
    if (!target) return;
    this.pinned = false;
    // A jump into a folded reply opens it.
    if (target.blk) this.unfolded.add(target.blk);
    this.scrollTarget = { id: target.id, center: true, fresh: true };
    this.flash = { id: target.id, on: true };
  }

  // ---- leaving, closing ---------------------------------------------------------------------

  // Back to the terminal: the header's switch (pane-chat) puts the agent's terminal back in
  // this pane's spot. It acts on the focused pane, so focus this one first.
  toTerminal() {
    // A thread (another agent's chat in a dialog) has no pane of its own: its agent's, if it has one.
    if (this.thread) {
      const p = panes().find((x) => x.terminal === this.addr)?.pane;
      if (p && !this.ended) this.revealPane(p);
      return;
    }
    const mine = this.myPane();
    if (!mine) return;
    run("pane.focus", { pane: mine });
    run("collie-pane-chat.toggle");
  }

  // The agent ended: its pane would have closed, so this one does.
  closeSelf() {
    const mine = this.myPane() ?? this.lastPane;
    if (mine) run("pane.close", { pane: mine });
  }

  // ---- message actions ----------------------------------------------------------------------

  // The column's left and right edges in the pane, for the action buttons under messages.
  edges() {
    const outer = Math.min(this.width, COLUMN + 36);
    const left = (this.width - outer) / 2 + 18;
    return { left, right: left + outer - 36 };
  }

  // A message's band, every part in order with its left edge in the pane: { what, x, w,
  // hover (shown only on hover), pill? }. The time takes a fixed width, so the places never
  // depend on how its digits draw.
  barLayout(bar) {
    const { left, right } = this.edges();
    const time = clock(bar.at);
    const parts = [];
    let at = 0;
    const add = (what, w, gap, more = {}) => { at += parts.length ? gap : 0; parts.push({ what, x: at, w, ...more }); at += w; };
    // Many pills in a narrow pane: the time goes first, so the row stays inside the column.
    const room = right - left, timeW = time ? (time.length > 5 ? 82 : 38) + ACT_GAP : 0;
    const need = bar.acts.length * (ACT + ACT_GAP) + ACT + (bar.pills?.length ?? 0) * (PILL + PILL_EDGE);
    // Reactions off (an add-on): no smiley; the pills already there still show.
    const order = bandOrder(bar.side, bar.acts, { time: Boolean(time) && need + timeW <= room, react: true });
    for (const what of order) {
      if (what === "time") add("time", timeW - ACT_GAP, ACT_GAP, { hover: true, text: time });
      // The pills PILL_GAP apart, PILL_EDGE from what comes before or after them.
      else if (what === "pills") (bar.pills ?? []).forEach((p, i) => add(`pill:${p.emoji}`, PILL, i ? PILL_GAP : PILL_EDGE, { pill: p }));
      else add(what, ACT, what === "react" && bar.side !== "user" ? PILL_EDGE : ACT_GAP, { hover: true });
    }
    const x0 = bar.side === "user" ? right - at : left;
    for (const p of parts) p.x += x0;
    return { x: x0, w: at, parts };
  }

  // Which part of a band the press was on (rows take no handlers of their own): the band is a
  // row of its own, so the list names it exactly; across, barLayout()'s places. The time
  // isn't a button.
  hitBar(row) {
    const x = this.press?.x;
    if (row.kind !== "band" || x === undefined || Date.now() - (this.press?.at ?? 0) > 3000) return null;
    const p = this.barLayout(row.bar).parts.find((p) => p.what !== "time" && x >= p.x && x <= p.x + p.w);
    if (p) this.hitLeft = p.x;
    return p?.what ?? null;
  }

  act(row, what, cx) {
    if (!what) return;
    // row: a message's bar ({ id, of, target, text, side, acts }) or its footer row.
    if (what === "copy") this.copy(row.text, row.id, cx);
    if (what === "reply") {
      const t = row.text.replace(/\s+$/, "");
      this.quote = { text: t.length > 280 ? t.slice(0, 279).trimEnd() + "…" : t };
      this.box.focus();
      this.saveSoon(cx);
    }
    if (what === "rewind") this.rewind(row, cx);
    if (what === "fork") this.fork(cx);
    if (what === "react") { this.keepIcons = row.of; this.openReactions(row, this.hitLeft); }
    // A pill: your reaction on or off.
    if (what.startsWith("pill:")) this.toggleReaction(row.of, row.target, what.slice(5), cx);
  }

  // ---- reactions ------------------------------------------------------------------------------

  // A message's reactions as pills: { emoji, you, agent }, the log's word with yours just sent.
  pills(id) {
    if (!id) return [];
    const list = [...(this.conv?.reactions?.get(id) ?? [])];
    const mine = this.myReacts.get(id);
    if (mine) for (const [emoji, on] of mine) {
      const i = list.findIndex((r) => r.by === "you" && r.emoji === emoji);
      if (on && i < 0) list.push({ emoji, by: "you" });
      if (!on && i >= 0) list.splice(i, 1);
    }
    const by = new Map();
    for (const r of list) {
      const p = by.get(r.emoji) ?? { emoji: r.emoji, you: false, agent: false };
      p[r.by === "you" ? "you" : "agent"] = true;
      by.set(r.emoji, p);
    }
    return [...by.values()];
  }

  // The emoji picker (mods/collie-chat-react), anchored to the button that was pressed: its left edge
  // at the button's, above it when there is room, else below; inside the pane's window area.
  openReactions(row, anchor) {
    const W = 360, H = 420;
    const p = this.pressWin, local = this.press;
    let at = "pointer";
    if (p && local?.x !== undefined) {
      const paneX = p.x - local.x, paneY = p.y - (local.y ?? 0);
      const left = anchor ?? local.x;
      const x = Math.max(8, Math.min(paneX + left, paneX + this.width - W - 8));
      const rowTop = p.y - 14, rowBottom = p.y + 14;
      const y = rowTop - H - 4 >= 8 ? rowTop - H - 4 : Math.min(rowBottom + 4, paneY + (this.height ?? 800) - H - 8);
      at = { x, y: Math.max(8, y) };
    }
    const fr = this.frequent(18);
    openOverlay({ mod: "collie-chat-react", kind: "popup", width: W, height: H, at,
      props: { pane: this.myPane(), target: row.of, text: row.target, height: H, width: W,
        frequent: [...fr, ...FREQUENT.filter((e) => !fr.includes(e))].slice(0, Math.max(FREQUENT.length, fr.length)),
        mine: this.pills(row.of).filter((p) => p.you).map((p) => p.emoji) } });
  }

  // How often and how lately you used each emoji (data/chat-emoji-uses.json): Slack's
  // frecency, each of the last ten uses weighed by how long ago it was.
  frequent(n) {
    const H = 3600000, now = Date.now();
    const weight = (age) => [[4 * H, 100], [24 * H, 80], [72 * H, 60], [168 * H, 40], [720 * H, 20], [2160 * H, 10]].find(([upTo]) => age <= upTo)?.[1] ?? 0;
    const score = (u) => (u.t?.length ? (u.n * u.t.reduce((s, t) => s + weight(now - t), 0)) / u.t.length : 0);
    return Object.entries(this.uses ?? {}).map(([e, u]) => [e, score(u)]).filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1]).slice(0, n).map(([e]) => e);
  }


  useEmoji(emoji) {
    const u = this.uses[emoji] ?? { n: 0, t: [] };
    this.uses = { ...this.uses, [emoji]: { n: u.n + 1, t: [Date.now(), ...u.t].slice(0, 10) } };
    fs.mkdir(`${appHome()}/data`, { recursive: true }).then(() => fs.writeFile(`${appHome()}/data/chat-emoji-uses.json`, JSON.stringify(this.uses))).catch(() => {});
  }

  // Your reaction on (or off) a message: one tag line to the agent, shown at once.
  // While the agent waits on the person (a menu, a question), it waits in the queue instead.
  toggleReaction(id, text, emoji, cx) {
    const on = !this.pills(id).some((p) => p.emoji === emoji && p.you);
    const mine = new Map(this.myReacts.get(id) ?? []);
    mine.set(emoji, on);
    this.myReacts.set(id, mine);
    if (on) this.useEmoji(emoji);
    const line = reactionLine(emoji, text, on);
    const st = this.status();
    if (st === "blocked" || this.asks.length) {
      this.queue.push({ id: `r${Date.now()}`, text: line, files: [], quote: null, raw: true, label: on ? `${emoji} reaction` : `${emoji} reaction removed` });
      this.saveSoon(cx);
    } else personHc(["send", this.addr, line]);
    cx.notify();
  }

  copy(text, id, cx) {
    cx.write_to_clipboard(text);
    this.copied = id;
    cx.timer.after(1500, (cx) => { if (this.copied === id) { this.copied = null; cx.notify(); } });
  }

  // The CLI's own rewind, on that message as nearly as it can: Claude Code's /rewind lists
  // the prompts with the newest last (Up once per later prompt); Codex's Esc Esc browses the
  // transcript from the last prompt (Left once per later prompt). Then the terminal shows it.
  rewind(row, cx) {
    if (this.status() === "working") { toast({ title: "The agent is working", body: "Stop it first, then rewind.", level: "info" }); return; }
    if (this.kind !== "claude" && this.kind !== "codex") {
      toast({ title: "Rewind isn't available", body: "This agent has no rewind command.", level: "info" });
      return;
    }
    const users = (this.conv?.items ?? []).filter((x) => x.kind === "user" && !x.from && !/^\//.test(x.text ?? ""));
    const i = users.findIndex((u) => u.id === row.of);
    const back = i < 0 ? 1 : users.length - i;
    cx.spawn(async (cx) => {
      if (this.kind === "claude") {
        await personHc(["send", this.addr, "/rewind"]);
        await cx.sleep(700);
        await hc(["keys", this.addr, ...Array(back).fill("up")]);
      } else {
        await hc(["keys", this.addr, "esc", "esc"]);
        await cx.sleep(500);
        if (back > 1) await hc(["keys", this.addr, ...Array(back - 1).fill("left")]);
      }
      this.toTerminal();
    });
  }

  // A copy of this conversation, continued in a new tab of this space (the CLI's own fork).
  fork(cx) {
    const session = agent.sessionOf(this.kind, this.path);
    if (!session) { toast({ title: "Can't fork", body: "This conversation has no saved session.", level: "info" }); return; }
    const tab = panes().find((p) => p.pane === this.myPane())?.tab;
    const space = spaces().find((s) => s.tabs.some((x) => x.id === tab));
    const folder = this.t?.foreground?.cwd ?? this.t?.cwd ?? undefined;
    run("tab.new", { space: space?.id, folder, argv: agent.forkArgv(this.kind, this.argv, session) });
  }

  // ---- model button and picker -----------------------------------------------------------------

  current() {
    if (!this.kind) return null;
    // A resumed conversation's log names the model it ran on before: until this process
    // writes, its arguments and settings say what it runs on.
    let meta = this.conv?.meta ?? {};
    const born = this.t?.created_ms;
    if (born && meta.at && meta.at < born) meta = { used: meta.used, window: meta.window };
    return agent.current(this.kind, this.argv, meta, this.dflt);
  }

  // The model picker (mods/collie-chat-models), as a popover just above the model button: the chat
  // works out everything it shows (both agents' models, efforts, permission modes) and passes
  // it as props. `at`: where the button was pressed, in the window.
  openPicker(at, cx, name = null) {
    const c = this.current();
    if (!c || this.picking) return;
    this.picking = true;
    cx.spawn(async (cx) => {
      try {
        const stale = !this.pickCache || Date.now() - this.pickCache.at > 60000 || this.pickCache.machine !== this.machine;
        if (stale) {
          const [claude, codex, omp, pi, known] = await Promise.all([agent.defaults("claude", this.machine), agent.defaults("codex", this.machine),
            agent.defaults("omp", this.machine), agent.defaults("pi", this.machine),
            knownAgents({ on: this.machine }).catch(() => [])]);
          const prog = (key) => known.find((a) => a.key === key || (a.run ?? [])[0] === key);
          this.pickCache = { at: Date.now(), machine: this.machine, dflts: { claude, codex, omp, pi },
            icons: Object.fromEntries(AGENT_KEYS.map((k) => [k, { icon: prog(k)?.icon ?? null, tint: Boolean(prog(k)?.tint) }])),
            // A failed probe keeps what was known before omp and pi were added: claude and codex
            // on offer, omp and pi only when reported installed.
            installed: Object.fromEntries(AGENT_KEYS.map((k) => [k, prog(k) ? prog(k).installed !== false : k === "claude" || k === "codex"])) };
        }
        const { dflts, icons, installed } = this.pickCache;
        if (this.kind) dflts[this.kind] = this.dflt ?? dflts[this.kind];
        // its machine out of reach now: the menu says so once a change is chosen (the restart waits for it)
        const offline = this.machine && !online(this.machine) ? this.machine : null;
        const currentRow = agent.rowFor(c.agent, c);
        // Installed agents only (and always the one running).
        const menus = Object.fromEntries(AGENT_KEYS.filter((k) => k === c.agent || installed[k])
          .map((k) => [k, agent.menuFor(k, dflts[k], k === c.agent ? currentRow : null)]));
        // As tall as the menu can get (chat-models' sizes): border and padding, another machine's
        // offline line, agent tabs, search, the list (it scrolls past 8 rows), separator, Reasoning header
        // and levels, Fast, Permissions, the new conversation's two lines, Restart (two lines).
        // Auto unless the CLI itself asks for another mode; Ask is never the silent default.
        const W = 340, H = 2 + 10 + 20 + 34 + 36 + 8 * 31 + 9 + 26 + 34 + 31 + 31 + 40 + 50;
        openOverlay({ mod: "collie-chat-models", kind: "popup", frame: "none", width: W, height: H,
          at: at ? { x: Math.max(8, at.x - W + 90), y: Math.max(8, at.y - H - 10) } : "pointer",
          props: { pane: this.pickKey(), offline, width: W, height: H, select: name ? findModel(menus, name) : null,
            current: { agent: c.agent, model: currentRow, effort: c.effort ?? null, fast: c.fast, perm: c.perm ?? null },
            menus, icons, permDefault: {
              claude: dflts.claude?.mode ?? "auto", codex: "auto",
              omp: dflts.omp?.perm ?? (dflts.omp?.mode === "yolo" ? "full" : "auto"), pi: null,
            } } });
      } finally {
        this.picking = false;
        cx.notify();
      }
    });
  }

  // /model typed in the box: the picker over the model button (before the first message, the
  // menu that chooses what it starts on), with the model named chosen. Without a picker (no
  // pane, no agent yet) it only says why nothing went.
  modelCommand(name, cx) {
    const b = this.composerAt;
    if (this.phase === "fresh") {
      if (!this.choice?.sel || !this.choice?.data) return;
      if (b) this.choice.at = { x: b.x + b.width - 120, y: b.y + b.height - 32, width: 80, height: 28 };
      choices.openMenu(this.choice, name ? findModel(this.choice.data.menus, name) : null);
      return;
    }
    if (!this.pickKey() || !this.current()) {
      this.note = { id: `note-${Date.now()}`, text: "Not sent: /model would change the model for every later agent." };
      cx.timer.after(6000, (cx) => { this.note = null; cx.notify(); });
      return;
    }
    this.openPicker(b ? { x: b.x + b.width - 90, y: b.y + b.height - 18 } : this.pickAt, cx, name);
  }

  // Who the picker's Restart is for (chat-models' props.pane, back in shared "collie-chat.restartreq"):
  // this chat's pane, or in a thread (no pane of its own) its agent.
  pickKey() {
    return this.thread ? (this.addr ? `thread:${this.addr}` : null) : this.myPane();
  }

  // Restarts the agent with what the picker chose; this chat follows the new one.
  applyPick(pick, cx) {
    if (this.thread) return this.switchTask(pick, cx);
    const mine = this.myPane();
    if (this.restarting || !mine || !this.t) return;
    this.restarting = true;
    cx.spawn(async (cx) => {
      try {
        const t = JSON.parse((await hc(["get", this.addr, "--json"])).stdout);
        const built = agent.argvFor(pick, { agent: this.kind, argv: t.foreground?.argv ?? [], session: agent.sessionOf(this.kind, this.path) });
        this.swapping = true;
        const next = await agent.restart(t, built, mine);
        this.follow_to(next);
        this.note = { id: `note-${Date.now()}`, text: built.resume ? "Restarted. The conversation continues." : `Started ${agent.NAMES[pick.agent]} with a handoff.` };
        cx.timer.after(6000, (cx) => { this.note = null; cx.notify(); });
      } catch (e) {
        toast({ title: "The agent didn't restart", body: plainError(e), level: "error" });
      }
      this.swapping = false;
      this.restarting = false;
      cx.notify();
    });
  }

  // A task's chat: collie task switch starts its worker again on the pick, in the same session
  // when the CLI stays the same (else with a handover), and ends the old one. Only collie
  // starts it, so it never gets a pane, a tab or herdr.chat (the parked sweep would end it);
  // and the Inbox's item follows the new worker, as after Resume.
  switchTask(pick, cx) {
    if (this.restarting || !this.addr) return;
    this.restarting = true;
    this.note = { id: `note-${Date.now()}`, text: "Restarting…" };
    cx.spawn(async (cx) => {
      try {
        const t = JSON.parse((await hc(["get", this.addr, "--json"])).stdout);
        const k = this.taskKey;
        const ref = k?.id != null ? String(k.id) : t.labels?.[LABELS.task];
        const folder = k?.folder ?? t.foreground?.cwd ?? t.cwd;
        if (!ref || !folder) throw new Error("This chat's task wasn't found.");
        const built = agent.argvFor(pick, { agent: this.kind, argv: t.foreground?.argv ?? [] });
        const on = k?.machine ?? this.machine;
        this.swapping = true;
        const r = await exec(`${appHome()}/bin/collie`, [...(on ? ["--on", on] : []), "service", "switch", ref, "--folder", folder,
          "--argv", JSON.stringify(built.base), "--json"]);
        let out = null;
        try { out = JSON.parse(r.stdout || "null"); } catch {}
        if (r.code !== 0 || !out?.terminal) throw new Error(out?.error || r.stderr?.trim().split("\n").pop() || "Its agent didn't start.");
        const addr = on && !String(out.terminal).includes("/") ? `${on}/${out.terminal}` : out.terminal;
        setShared("tasks.thread", { ...(shared("tasks.thread") ?? {}), terminal: addr, log: null, note: null, at: Date.now() });
      } catch (e) {
        this.note = null;
        toast({ title: "The agent didn't restart", body: plainError(e), level: "error" });
      }
      this.swapping = false;
      this.restarting = false;
      cx.notify();
    });
  }

  // A finished or stopped task's Resume: collie task resume starts its agent again on its session
  // (a handoff when that's gone); the Inbox's item then follows the new agent.
  resumeTask(cx) {
    const k = this.taskKey;
    if (!k || this.resuming) return;
    this.resuming = true;
    cx.spawn(async (cx) => {
      try {
        const out = await apiClient()
          .task([...(k.machine ? ["--on", k.machine] : []), "start", String(k.id), "--json", "--folder", k.folder])
          .catch((error) => ({ error: String(error?.message ?? error) }));
        if (!out?.terminal) throw new Error(out?.error || "Its agent didn't start.");
        const addr = k.machine && !String(out.terminal).includes("/") ? `${k.machine}/${out.terminal}` : out.terminal;
        setShared("tasks.thread", { ...(shared("tasks.thread") ?? {}), terminal: addr, log: null, note: null, at: Date.now() });
      } catch (e) {
        toast({ title: "Couldn't resume the task", body: plainError(e), level: "error" });
      }
      this.resuming = false;
      cx.notify();
    });
  }

  button(id, label, icon, kind, t, fn) {
    const primary = kind === "primary";
    return h_flex().id(id).h(28).flex_none().gap(6).items_center().rounded(7).cursor_pointer().text_size(12.5).font_medium()
      .pl(icon ? 7 : 10).pr(10)
      .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground).hover((s) => s.opacity(0.88)))
      .when(kind === "secondary", (el) => el.border_1().border_color(t.input).bg(t.background).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .when(kind === "ghost", (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); cx.notify(); })
      .when(Boolean(icon), (el) => el.child(svg(icon).size(14).flex_none()))
      .child(label);
  }

  // Keeps the newest row in view, once this render's rows (and their measured heights) are in.
  // The next layout's transcriptWindow() turns this request into an exact scroll offset.
  follow_bottom(rows) {
    if (this.reanchor) {
      this.reanchor = false;
      const id = this.anchor && Date.now() < this.anchor.until ? this.anchor.id : null;
      if (id && rows.some((r) => r.id === id)) this.scrollTarget = { id, fresh: true };
    }
    if (!this.stick) return;
    this.stick = false;
    if (this.pinned) this.scrollTarget = { bottom: true, fresh: true };
  }

  // The row whose vertical extent contains `y`.
  rowAt(y, count = this.currentRows?.length ?? 0) {
    if (!count) return 0;
    let lo = 0, hi = count - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.offsetAt(mid) <= y) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  // Where the transcript is scrolled to and the rows to draw: the visible range, the wider drawn
  // window around it, and the exact top when a reveal was asked for. The plain scroll area draws
  // only this window, so TextViews (and their selection handlers) live in a normal render pass.
  transcriptWindow(rows, viewH) {
    const count = rows.length;
    const contentH = Math.max(0, this.totalHeight);
    this.offsetAt(count);
    const maxScroll = Math.max(0, contentH - viewH);
    const native = Math.max(0, this.scroll?.offset?.().y ?? 0);
    if (this.pinned && this.listH && !this.scrollTarget) this.scrollTarget = { bottom: true };
    if (this.scrollTarget) {
      const target = this.scrollTarget;
      if (target.fresh) { this.revealTried = null; target.fresh = false; }
      const want = target.bottom ? maxScroll : (() => {
        const index = rows.findIndex((row) => row.id === target.id);
        if (index < 0) return null;
        const top = this.offsetAt(index);
        return target.center
          ? Math.max(0, Math.min(maxScroll, top + (this.sizes[index] ?? 0) / 2 - viewH / 2))
          : Math.max(0, Math.min(maxScroll, top));
      })();
      if (want == null || Math.abs(native - want) <= 1) {
        this.scrollTarget = null;
        this.revealTried = null;
      } else {
        const key = `${target.bottom ? "bottom" : target.id}:${target.center ? "center" : "top"}@${Math.round(want)}`;
        // scroll_to_item() leaves a fully visible child where it is. If the scroll area did not
        // move to the requested offset, drop the reveal and draw the normal buffered window
        // around where it actually is instead of pinning one viewport forever.
        if (this.revealTried?.key === key && Math.abs(this.revealTried.native - native) <= 1) {
          this.scrollTarget = null;
          this.scrollTop = native;
        } else {
          this.revealTried = { key, native };
          const height = Math.max(0, Math.min(viewH, contentH - want));
          const start = count ? this.rowAt(want, count) : 0;
          const end = count ? Math.min(count, this.rowAt(Math.max(0, Math.min(contentH - 1, want + viewH - 1)), count) + 1) : 0;
          this.scrollTop = want;
          this.scrollSeen = native;
          this.range = { start, end };
          return { start, end, renderStart: start, renderEnd: end, top: want, height, exact: true };
        }
      }
    }
    const now = Date.now();
    if (this.scrollTop == null || now - (this.wheelAt ?? 0) > 150 || Math.abs(native - this.scrollTop) > viewH) this.scrollTop = native;
    this.scrollTop = Math.max(0, Math.min(maxScroll, this.scrollTop));
    this.scrollSeen = native;
    const current = this.scrollTop;
    const lo = Math.max(0, Math.min(current, native) - TRANSCRIPT_PAD);
    const hi = Math.min(contentH, Math.max(current, native) + viewH + TRANSCRIPT_PAD);
    const start = count ? this.rowAt(current, count) : 0;
    const end = count ? Math.min(count, this.rowAt(Math.max(0, Math.min(contentH - 1, current + viewH - 1)), count) + 1) : 0;
    const renderStart = count ? this.rowAt(lo, count) : 0;
    const renderEnd = count ? Math.max(end, Math.min(count, this.rowAt(Math.max(0, Math.min(contentH - 1, hi)), count) + 1)) : 0;
    this.range = { start, end };
    const top = renderStart < count ? this.offsetAt(renderStart) : contentH;
    const bottom = renderEnd < count ? this.offsetAt(renderEnd) : contentH;
    return { start, end, renderStart, renderEnd, top, height: Math.max(0, bottom - top), exact: false };
  }

  // A full-size message instead of the conversation: finding it, not found, ended.
  notice(t, title, body, actions = []) {
    return v_flex().flex_1().min_h(0).items_center().justify_center().px(24).gap(6)
      .child(svg("mods/collie-chrome/terminal.svg").size(18).flex_none().text_color(t.dim))
      .child(div().pt(4).font_medium().text_color(t.foreground).child(title))
      .when(Boolean(body), (el) => el.child(div().max_w(360).text_center().text_size(12.5).text_color(t.muted).child(body)))
      .when(actions.length > 0, (el) => el.child(h_flex().pt(8).gap(6).children(actions)));
  }

  // ---- the conversation's rows ----------------------------------------------------------------

  rows() {
    const version = `${this.convGeneration ?? 0}:${this.conv?.version ?? 0}`;
    const opened = [...(this.opened ?? [])].sort().join("\u001f");
    const findQuery = this.findQuery();
    const cardsSig = this.timelineCards().map((card) => `${card.id}:${JSON.stringify(card.strips, (key, value) => ["fn", "state", "owner"].includes(key) ? undefined : value)}`).join("\u001f");
    const unfolded = [...(this.unfolded ?? [])].sort().join("\u001f");
    const transient = [...(this.pending ?? []), ...(this.replied ?? []), ...(this.askEnds ?? [])].map((x) => this.rowContent(x));
    transient.push(this.note?.id ?? "", this.note?.text ?? "", JSON.stringify([...(this.myReacts ?? new Map())]));
    const signature = JSON.stringify([version, Math.floor(this.width / 8), opened, findQuery, cardsSig, unfolded, this.start, this.end, transient,
      this.status(), this.taskSig?.(), this.firstTask, this.kind, this.addr, this.role, this.taskRef, this.t?.template,
      this.tasks?.map((task) => [task.id, task.ref, task.title]), dayOf(Date.now()),
      [...(this.results ?? new Map())], Object.keys(this.views ?? {}).sort()]);
    if (this.rowsCache?.signature === signature) {
      this.rowCacheHits = (this.rowCacheHits ?? 0) + 1;
      return this.rowsCache.rows;
    }
    const rows = this.spaced(this.buildRows());
    this.rowCacheMisses = (this.rowCacheMisses ?? 0) + 1;
    const keyContext = `${findQuery}|${opened}|${JSON.stringify([...(this.results ?? new Map())])}|${Object.keys(this.views ?? {}).sort()}`;
    const previousRows = this.currentRows, previousKeys = this.currentKeys;
    // With Find on, a streaming row's key gains `|f:q` when its text starts matching; do not
    // reuse keys then, since the item's text is mutated in place.
    const sameContext = !findQuery && this.keyContext === keyContext;
    const keys = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      keys[i] = sameContext && previousKeys?.[i] && sameKeyInput(previousRows?.[i], row)
        ? previousKeys[i]
        : this.key(row);
    }
    this.keyContext = keyContext;
    // Contents are computed lazily: serializing every row's text on each streaming update is
    // the bulk of a long chat's render and pushes it past Herdr's budget.
    this.rowsCache = { signature, rows, keys, contents: new Array(rows.length) };
    return rows;
  }

  buildRows() {
    const out = [];
    // The rows from `from` on are one message's block (spaced()).
    const block = (from, blk) => { for (let k = from; k < out.length; k++) out[k] = { ...out[k], blk }; };
    if (this.start === 0) out.push({ kind: "top", id: "top" });
    else if (this.start) out.push({ kind: "loading", id: "loading" });
    const items = this.conv?.items ?? [];
    const working = this.status() === "working";
    // The space's tasks' news lines (newsLines()): Herdr's in place, the rest each before the
    // first thing said after its moment.
    const news = this.newsLines(items);
    this.loadAskEnds();
    // Start screens answered or gone (screens.js): this agent's, and an Assistant's workers'.
    const screenEnds = [[this.addr, null], ...this.workerTasks()].flatMap(([addr, x]) => (addr ? cardsOf(addr) : [])
      .filter((c) => c.state !== "open").map((c) => ({ at: c.opened,
        row: { kind: "askend", id: `se:${c.id}`, text: `${x?.ref ? `${x.ref} · ` : ""}${c.cli}'s start screen · ${c.how}` } })));
    // Cards waiting on the person, in the timeline at their moment (DECISIONS, Chat): this
    // agent's own question in place of its "Asked you" line, the rest by time.
    const cards = this.timelineCards();
    const ownQ = cards.find((c) => c.question && c.owner === this.cards);
    let qAt = -1;
    if (ownQ) for (let i = items.length - 1; i >= 0; i--) if (items[i].kind === "ask" && !items[i].closed) { qAt = i; break; }
    const tasks = [...news.extra, ...this.askEnds.map((e) => ({ at: e.at, row: { kind: "askend", id: `ae:${e.id}`, text: `${e.title} · ${e.how}` } })), ...screenEnds,
      ...cards.filter((c) => !(c === ownQ && qAt >= 0)).map((c) => ({ at: c.at, card: c }))]
      .sort((a, b) => a.at - b.at);
    // A card is a run of strips, one list row each (strips.js), kept together as one block.
    const putCard = (c) => c.strips.forEach((s, j) => out.push({ kind: "cardstrip", id: `cs:${c.id}:${s.key}`, s, blk: c.id, first: j === 0, last: j === c.strips.length - 1,
      sig: strips.sig(s), owner: c.owner, ask: c.ask }));
    const put = (e) => { if (e.card) putCard(e.card); else out.push(e.row); };
    let ti = 0;
    // A day's line where a new day starts (Today, Yesterday, a weekday, a date), the first too.
    const days = new Set();
    const dated = (at) => {
      if (!(at > 1e12)) return;
      const d = dayOf(at);
      if (!days.has(d) && d > Math.max(-1, ...days)) { days.add(d); out.push({ kind: "day", id: `day:${d}`, text: dayLabel(at) }); }
    };
    // The session's first message: the first user item (news read out of it comes before it, #589).
    const first = firstUser(items);
    for (let i = 0; i < items.length; i++) {
      let x = items[i];
      while (ti < tasks.length && x.at && tasks[ti].at < x.at) { dated(tasks[ti].at); put(tasks[ti++]); }
      if (i === qAt) { putCard(ownQ); continue; }
      if (x.kind === "news") { const r = news.inline.get(x.id); if (r) { dated(x.at); out.push(r); } continue; }
      // An Autopilot wake: one quiet line, never its words (core/chat-log.js pilotLine).
      if (x.kind === "pilot") { dated(x.at); out.push({ kind: "pilot", id: x.id, text: pilotLine(x) }); continue; }
      if (x.kind !== "mark") dated(x.at);
      // A message this agent sent another (SHEP-27): "Assistant → SHEP-4", drawn as another agent's message is.
      if (x.kind === "sent") {
        if (x.text) out.push({ kind: "brief", id: x.id, label: `Message to ${sentTo(x, (a) => this.sender(a))}`, text: unsigned(x.text), at: x.at,
          who: selfName({ assistant: this.role === "assistant" || assistant(this.t), task: this.taskRef, kind: this.kind }), to: sentTo(x, (a) => this.sender(a)) });
        continue;
      }
      // This chat started the agent from a template with the person's words as its task: the
      // template's part is a quiet row, the person's words their own message.
      const ft = this.firstTask?.trim();
      if (i === first && this.start === 0 && x.kind === "user" && ft && this.t?.template && String(x.text ?? "").trim().endsWith(ft)) {
        const body = String(x.text).trim().slice(0, -ft.length).trim();
        if (body) out.push({ kind: "brief", id: `${x.id}:b`, label: "New session", text: body });
        x = { ...x, text: ft };
      }
      if (x.kind === "user" && !(i === first && ft && x.text === ft) && this.brief(x, i, first)) {
        // Not typed by the person: a launch brief or another agent's message, as a quiet row.
        // A fresh start's handover says it all in its label.
        const restart = /^<restart>/.test(x.text ?? "");
        // Another agent's message (who: its sender) is drawn as a message (SHEP-12).
        out.push({ kind: "brief", id: x.id, label: this.brief(x, i, first), text: restart ? x.text.replace(/<\/?restart>/g, "") : x.from ? unsigned(x.text) : x.text, bare: restart, ...(x.from ? { who: fromName(x, (f, t) => this.sender(f, t), this.names()), at: x.at } : {}) });
        continue;
      }
      if (x.kind === "user") {
        const from = out.length;
        if (x.replyTo) out.push({ kind: "replyref", id: `rr:${x.id}`, to: x.replyTo, of: x.id, side: "user" });
        // Rewind goes to a prompt; a /command isn't one.
        out.push(x);
        const chips = this.mentioned(x.text);
        if (chips.length) out.push({ kind: "chips", id: `tc:${x.id}`, tasks: chips.map((t) => ({ id: t.id, ref: taskRef(t), title: t.title })) });
        if (x.paths?.length) out.push({ kind: "imgs", id: `i:${x.id}`, paths: x.paths });
        // Its actions in a band row under it (the row above draws them too: band()).
        if (x.text) {
          const bar = { id: `b:${x.id}`, of: x.id, target: x.text, text: x.text, side: "user", at: x.at, pills: this.pills(x.id),
            acts: bandActs("user", x.text, { from: x.from }) };
          out[out.length - 1] = { ...out[out.length - 1], bar };
          out.push({ kind: "band", id: `ab:${x.id}`, bar });
        }
        block(from, x.id);
        continue;
      }
      if (x.kind === "agent") {
        const ps = parts(x.text);
        const first = out.length;
        // A long reply: its first lines (the part where they end cut off there), then Show more.
        const fold = this.foldOf(x, ps);
        const clip = (n) => (fold && !fold.open ? fold.clips.get(n) : undefined);
        if (ps.length === 1 && ps[0].type === "md") out.push(clip(0) ? { ...x, clip: clip(0) } : x);
        else ps.forEach((p, n) => {
          if (fold && !fold.open && n > fold.last) return;
          if (p.type === "md") out.push({ kind: "agent", id: `${x.id}:${n}`, text: p.text, clip: clip(n) });
          else {
            out.push({ kind: "codehead", id: `${x.id}:h${n}`, lang: p.lang, code: p.code });
            out.push({ kind: "code", id: `${x.id}:c${n}`, lang: p.lang, code: p.code, clip: clip(n) });
          }
        });
        if (fold) out.push({ kind: "fold", id: `fold:${x.id}`, of: x.id, open: fold.open });
        // Every message of the agent's gets its own actions and reactions, also while it works;
        // only the one it may still be writing (the newest, while working) waits. The actions go
        // under its last row.
        if (!(working && i === items.length - 1) && out.length > first) {
          const bar = { id: `b:${x.id}`, of: x.id, target: x.text, text: x.text, side: "agent", at: x.at, pills: this.pills(x.id),
            acts: bandActs("agent", x.text, { fork: Boolean(this.kind) }) };
          out[out.length - 1] = { ...out[out.length - 1], bar };
          out.push({ kind: "band", id: `ab:${x.id}`, bar });
        }
        block(first, x.id);
      } else if (x.kind !== "mark") out.push(x);
    }
    while (ti < tasks.length) { dated(tasks[ti].at); put(tasks[ti++]); }
    // Words that answered a card, shown at once, until the log has them right after their
    // question (log.js answers()): they are the newest thing said, so they go last.
    // What was typed while it works (here, in the web app or its terminal) waits in its CLI's
    // queue until it takes it at its next step: shown at once, quietly, as Queued.
    const st = this.status();
    const queue = st === "working" || st === "blocked" ? this.conv?.queued?.() ?? [] : [];
    const inQueue = new Set(queue.map((q) => norm(q.text)));
    if (this.replied.length || this.pending.length || queue.length) dated(Date.now());
    for (const r of this.replied) out.push({ kind: "user", id: `rp:${r.id}`, text: r.text });
    for (const p of this.pending) {
      const from = out.length;
      if (p.replyTo) out.push({ kind: "replyref", id: `rr:${p.id}`, to: p.replyTo, of: p.id, side: "user" });
      const queued = !p.waiting && p.delivered && inQueue.has(norm(p.text));
      out.push({ kind: "pending", id: p.id, text: p.text, files: p.files, failed: p.failed, late: p.late, waiting: p.waiting, delivered: p.delivered });
      if (p.paths?.length) out.push({ kind: "imgs", id: `i:${p.id}`, paths: p.paths, faded: !p.delivered });
      if (queued) out.push(this.queuedLine(p.id));
      block(from, p.id);
    }
    for (const q of queue) {
      if (this.pending.some((p) => norm(p.text) === norm(q.text))) continue;
      const from = out.length;
      out.push({ kind: "pending", id: `q:${q.id}`, text: q.text, files: q.images ? [imagesLine(q.images)] : [], delivered: true });
      out.push(this.queuedLine(`q:${q.id}`));
      block(from, `q:${q.id}`);
    }
    if (this.note) out.push({ kind: "note", id: this.note.id, text: this.note.text });
    if (out.length) out.push({ kind: "end", id: "end" });
    return out;
  }

  // How a long reply folds, or null when it's short (or holds what Find looks for): { open,
  // clips: part → px its words show, last: the last part shown }. Its parts' heights are
  // estimated from their words.
  foldOf(x, ps) {
    const q = this.findQuery().toLowerCase();
    if (q && String(x.text).toLowerCase().includes(q)) return null;
    const w = Math.max(240, Math.floor(Math.min(this.width, COLUMN) * 0.8)) - 24;
    const est = ps.map((p) => (p.type === "md" ? wrapLines(p.text, w) * LINE_H : 34 + 16 + p.code.split("\n").length * 19));
    if (est.reduce((a, b) => a + b, 0) <= FOLD_TALL * LINE_H) return null;
    if (this.unfolded.has(x.id)) return { open: true, clips: new Map(), last: ps.length - 1 };
    const clips = new Map();
    let left = FOLD * LINE_H, last = ps.length - 1;
    for (let n = 0; n < ps.length; n++) {
      if (est[n] < left && n < ps.length - 1) { left -= est[n]; continue; }
      clips.set(n, Math.max(3 * LINE_H, ps[n].type === "md" ? left : left - 34));
      last = n;
      break;
    }
    return { open: false, clips, last };
  }

  // Show more / Show less. Opening grows the reply downward from where it is, and the list
  // stops following the newest, so what is being read stays put; closing one read from far
  // down brings its start back into view.
  toggleFold(row, rows) {
    this.pinned = false;
    if (!this.unfolded.has(row.of)) { this.unfolded.add(row.of); return; }
    this.unfolded.delete(row.of);
    const i = rows.findIndex((r) => r.blk === row.of && r.kind !== "replyref");
    if (i >= 0 && i <= (this.range?.start ?? 0) && rows[i]) this.scrollTarget = { id: rows[i].id, fresh: true };
  }

  // One even rhythm (DECISIONS, Chat > Spacing). Rows of one block sit as they are; at a
  // block's edges a row drops its outer room (top0 / bot0), and between blocks goes one gap
  // row, so every block is GAP from the next: a message with its band, a run of quiet lines
  // (tools, "Message from …", artifact lines) sitting tight together, a card. A band is always
  // ACT_ROW: BAND_IN of air, then the actions' row at its foot, shown or not.
  spaced(rows) {
    const quiet = (r) => r.kind === "tools" || r.kind === "brief" || r.kind === "askend" || r.kind === "pilot" || r.kind === "tasknews";
    const of = (r) => r.blk ?? (quiet(r) ? "quiet" : r.id);
    // How far a row's words sit inside its edge once its outer room is gone (a reply line's
    // small text sits in an 18 px line; it only ever starts a block).
    const inset = (r, edge) => (quiet(r) ? QUIET_IN[edge] : r.kind === "replyref" ? 5 : 0);
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      let r = rows[i];
      const prev = rows[i - 1], next = rows[i + 1];
      const top0 = !prev || of(prev) !== of(r), last = !next || of(next) !== of(r);
      // A message's last row sits flush on its band.
      const bot0 = last || next?.kind === "band";
      if (r.kind === "band") {
        r.bar.box = { top: BAND_IN, h: ACT };
        out.push({ ...r, h: ACT_ROW });
      } else if (top0 || bot0) out.push({ ...r, top0, bot0 });
      else out.push(r);
      if (last && next) {
        const h = Math.max(0, GAP - (r.kind === "band" ? 0 : inset(r, "bottom")) - inset(next, "top"));
        out.push({ kind: "gap", id: `g:${r.id}`, h });
      }
    }
    return out;
  }

  // Who sent a message with hc (<hc from="t7 herd-12-fix-login">): its role or task as people
  // know it ("Reviewer", "HERD-12", "Assistant on vm-ssa"), never its terminal address. An
  // artifact's form says its title; the person's own lines (a kept secret) are "You". A sender
  // outside any terminal (from="<machine>/ppid:123") or one gone goes by the name it signed
  // the message with (text: "From HERD-76: …"), else "Another agent".
  sender(from, text = null) {
    // core/chat-view.js: the web app's chat names senders the same way.
    return senderName(from, text, { find: (a) => terminals().find((x) => x.address === a), machine:this.machine, taskOf: (a) => this.workerTasks().get(a)?.ref ?? null, here: coreName(), machineName: this.names().machineName });
  }

  // How another Assistant's machine is named (core/chat-view.js fromName): the person's name for it, as the sidebar's.
  names() {
    return { machineName: (m) => m || "This computer", here: this.machine ?? coreName() };
  }

  // Whose ask a card shows: the CLI's short name ("Claude asks").
  cli() {
    return { claude: "Claude", codex: "Codex", omp: "oh-my-pi", pi: "Pi" }[this.kind] ?? "Agent";
  }

  // The empty box's words: whom it writes to.
  placeholder() {
    if (this.role === "assistant" || assistant(this.t)) return "Message the Assistant";
    if (this.thread && this.taskRef) return `Message Driver@${this.taskRef}`;
    return `Message ${agent.NAMES[this.kind] ?? "the agent"}`;
  }

  // A user message the person didn't type, in words for its quiet row, else null: the session's
  // first message when the agent was started from a template (a assistant), as a handoff, or
  // for a task (collie); and any message another agent sent with hc.
  brief(x, i, first = 0) {
    // core/chat-view.js: the web app's chat labels them the same way. first: where the session's
    // first message is (firstUser()).
    return briefLabel(x, i, { first, start: this.start, template: this.t?.template ?? null, task: Boolean(this.t?.labels?.[LABELS.task]), sender: (f, t) => this.sender(f, t), ...this.names() });
  }

  // What a row's height depends on: measured once per key and width.
  key(x) {
    const q = this.findQuery();
    const found = q && String(x.text ?? x.code ?? "").toLowerCase().includes(q.toLowerCase()) ? `|f:${q}` : "";
    const open = (x.kind === "tools" || x.kind === "brief" || x.kind === "think") && this.opened.has(x.id);
    const shown = open && x.steps ? x.steps.filter((s) => this.results.get(s.id) != null).length : 0;
    const streaming = x.streaming === true;
    return `${x.id}|${x.kind}${x.closed ? `.${x.closed}` : ""}${streaming ? "|streaming" : ""}|${open ? `o${x.steps?.length ?? 1}.${shown}` : ""}|${x.from ? 1 : 0}${x.failed ? 1 : 0}${x.late ? 1 : 0}${x.waiting ? 1 : 0}${x.images ? 1 : 0}${x.files?.length ?? 0}|${x.paths?.length ?? 0}${x.paths?.every((p) => this.views[p]) ? "v" : ""}|${(x.pills ?? []).map((p) => p.emoji + (p.you ? 1 : 0) + (p.agent ? 1 : 0)).join("")}|${x.bar ? "b" : ""}${x.kind === "cardstrip" ? `|cs${x.sig}${x.first ? "F" : ""}${x.last ? "L" : ""}` : ""}|${x.clip ? `c${x.clip}` : ""}${x.open ? "o" : ""}${x.kind === "day" ? x.text : ""}|${x.top0 ? "T" : ""}${x.bot0 ? "B" : ""}${x.h ?? ""}${found}`;
  }

  rowContent(x) {
    return JSON.stringify([x.text, x.code, x.steps?.map((step) => [step.line, step.out]), x.paths, x.files,
      x.pills, x.sig, x.clip, x.closed, x.failed, x.late, x.waiting, x.delivered, x.open]);
  }

  // A cheap fingerprint of what rowContent() serializes. A streaming row's growing text
  // changes its length here, so unchanged rows can skip serializing their whole text.
  rowSig(x) {
    const text = x.text ?? "", code = x.code ?? "";
    let stepChars = 0;
    if (x.steps) for (const step of x.steps) stepChars += (step.line?.length ?? 0) + (step.out?.length ?? 0);
    const paths = x.paths ? x.paths.map((p) => p.length).join(",") : "";
    return `${text.length}.${text.charCodeAt(0)}.${text.charCodeAt(text.length - 1)}|${code.length}|${x.steps?.length ?? 0}:${stepChars}|${paths}|${x.files?.length ?? 0}|${x.pills?.length ?? 0}|${x.sig ?? ""}|${x.clip ?? ""}|${x.closed ?? ""}|${x.failed ? 1 : 0}${x.late ? 1 : 0}${x.waiting ? 1 : 0}${x.delivered ?? ""}${x.open ? 1 : 0}|${x.who ? 1 : 0}`;
  }

  measuredHeight(key, fallback) {
    this.heightReads++;
    const value = this.heights.get(key);
    if (value === undefined) return fallback;
    this.heightHits++;
    this.heights.delete(key);
    this.heights.set(key, value);
    this.measuredAt.set(key, this.measuredAt.get(key));
    return value;
  }

  setHeight(key, height, content, protectedKeys = new Set()) {
    this.heights.delete(key);
    this.heights.set(key, height);
    this.measuredAt.set(key, Date.now());
    this.measureContent.set(key, content);
    const index = this.currentIndexes?.get(key) ?? -1;
    if (index >= 0) this.updateSize(index, height);
    this.estimates?.delete(key);
    const limit = Math.max(2, (this.currentRows?.length ?? 0) * 2);
    for (const old of this.heights.keys()) {
      if (this.heights.size <= limit) break;
      if (protectedKeys.has(old) || old === key) continue;
      // An off-screen row may be protected by a stale range from the previous frame.
      const evicted = this.currentIndexes?.get(old) ?? -1;
      const visible = this.range && evicted >= this.range.start && evicted < this.range.end;
      if (visible) continue;
      if (evicted >= 0) this.updateSize(evicted, this.guess(this.currentRows[evicted]));
      this.heights.delete(old);
      this.measuredAt.delete(old);
      this.measureContent.delete(old);
      this.estimates?.delete(old);
    }
    if (this.estimates) for (const old of this.estimates.keys()) {
      if (this.estimates.size <= limit) break;
      if (protectedKeys.has(old) || this.heights.has(old)) continue;
      this.estimates.delete(old);
    }
  }

  resetHeights(ratio = 1) {
    if (ratio !== 1) for (const [key, height] of this.heights) {
      this.estimates ??= new Map();
      this.estimates.set(key, height * ratio);
    }
    this.heights.clear(); this.measuredAt.clear(); this.measureContent.clear();
    this.measureQueue.clear();
    this.measureGen++;
    if (this.currentRows) this.prepareSizes(this.currentRows, this.currentKeys, true);
  }

  updateSize(index, height) {
    const previous = this.sizes[index] ?? 0;
    this.sizes[index] = height;
    this.totalHeight += height - previous;
    this.offsetPrefix = Math.min(this.offsetPrefix, index);
  }

  prepareSizes(rows, keys, force = false) {
    // Compute the whole table first: Herdr stops a render that runs past its budget, and an
    // interrupt mid-loop used to leave currentRows and the new array's length on the view with
    // holes in the entries. The next draw then skipped prepareSizes (the lengths matched) and
    // died on `.h(sizes[index])` with undefined ("expected a number, got nil").
    const indexes = new Map(keys.map((key, index) => [key, index]));
    const sizes = new Array(rows.length);
    const rowOffsets = new Array(rows.length + 1);
    // Offsets are cumulative from zero; leaving index 0 undefined turns every offset into NaN,
    // so rowAt() falls back to row 0 while the window is pinned to the bottom and nothing shows.
    rowOffsets[0] = 0;
    // Reuse unchanged rows' sizes: on a long chat, guessing every row's wrapped text height on
    // each streaming update is what pushes a render past Herdr's budget. `force` (width change)
    // recomputes all of them. The inputs are saved as numbers because a streaming item's text
    // is mutated in place, so comparing the row objects would miss the change.
    const previousKeys = force ? null : this.currentKeys;
    const previousSizes = force ? null : this.sizes;
    const previousText = force ? null : this.sizeText;
    const previousCode = force ? null : this.sizeCode;
    const previousSteps = force ? null : this.sizeSteps;
    const previousWho = force ? null : this.sizeWho;
    const previousPaths = force ? null : this.sizePaths;
    const previousCardLines = force ? null : this.sizeCardLines;
    const textLens = new Uint32Array(rows.length);
    const codeLens = new Uint32Array(rows.length);
    const stepsLens = new Uint32Array(rows.length);
    const whoFlags = new Uint32Array(rows.length);
    const pathsLens = new Uint32Array(rows.length);
    const cardLines = new Uint32Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const textLen = row.text?.length ?? 0;
      const codeLen = row.code?.length ?? 0;
      const stepsLen = row.steps?.length ?? 0;
      const who = row.who ? 1 : 0;
      let pathsLen = 0;
      if (row.paths) for (const path of row.paths) pathsLen += path.length;
      const cardLine = row.s?.lines?.length ?? 0;
      textLens[i] = textLen;
      codeLens[i] = codeLen;
      stepsLens[i] = stepsLen;
      whoFlags[i] = who;
      pathsLens[i] = pathsLen;
      cardLines[i] = cardLine;
      if (previousKeys && previousText && previousKeys[i] === keys[i]
        && previousText[i] === textLen && previousCode[i] === codeLen && previousSteps[i] === stepsLen
        && previousWho[i] === who && previousPaths[i] === pathsLen && previousCardLines[i] === cardLine) {
        const height = previousSizes[i];
        if (Number.isFinite(height) && height > 0) { sizes[i] = height; continue; }
      }
      const measured = this.measuredHeight(keys[i], this.estimates?.get(keys[i]));
      const value = Number.isFinite(measured) && measured > 0 ? measured : this.guess(row);
      sizes[i] = Number.isFinite(value) && value > 0 ? Math.min(value, 40000) : 60;
    }
    this.sizeText = textLens;
    this.sizeCode = codeLens;
    this.sizeSteps = stepsLens;
    this.sizeWho = whoFlags;
    this.sizePaths = pathsLens;
    this.sizeCardLines = cardLines;
    const totalHeight = sizes.reduce((total, height) => total + height, 0);
    for (let i = 0; i < rows.length; i++) rowOffsets[i + 1] = rowOffsets[i] + sizes[i];
    // Assign only after the table is complete, currentRows last: the draw's skip check reads
    // currentRows and sizes.length, so a partial assignment must not look prepared.
    this.currentKeys = keys;
    this.currentIndexes = indexes;
    this.sizes = sizes;
    this.rowOffsets = rowOffsets;
    this.totalHeight = totalHeight;
    this.offsetPrefix = rows.length;
    this.currentRows = rows;
  }

  offsetAt(index) {
    for (let i = this.offsetPrefix; i < index; i++) this.rowOffsets[i + 1] = this.rowOffsets[i] + this.sizes[i];
    this.offsetPrefix = Math.max(this.offsetPrefix, index);
    return this.rowOffsets[index] ?? 0;
  }

  // A row's height before it is measured: bands and gaps are as tall as spaced() made them.
  guess(x) {
    return x.kind === "band" || x.kind === "gap" ? x.h : this.guessBare(x);
  }

  guessBare(x) {
    const w = Math.min(this.width, COLUMN) - 36;
    const lines = (text, width) => String(text ?? "").split("\n").reduce((n, l) => n + Math.max(1, Math.ceil((l.length * 7) / Math.max(120, width))), 0);
    switch (x.kind) {
      case "end": return 10;
      case "top": case "loading": case "note": return 36;
      case "brief": return this.opened.has(x.id) ? (x.who ? 46 + lines(x.text, w - 50) * 20 : 32 + lines(x.text, w) * 19) : 20;
      case "replyref": return 22;
      case "chips": return 30;
      case "imgs": return this.fitThumbs(x.paths).h + 8;
      case "codehead": return 34;
      case "code": return 16 + (x.clip ?? String(x.code).split("\n").length * 19);
      case "fold": case "queued": return 26;
      case "day": return 18;
      case "user": case "pending": return 30 + lines(x.text, w * 0.8 - 24) * 20 + (x.from ? 17 : 0) + ((x.images || x.files?.length) ? 20 : 0);
      case "agent": return 30 + (x.clip ?? lines(x.text, w * 0.8 - 24) * 21);
      case "think": return this.opened.has(x.id) ? 26 + lines(x.text, w) * 19 : 20;
      case "tools": return this.opened.has(x.id) ? 26 + x.steps.length * 19 : 20;
      case "artifact": return x.pending || x.line ? 20 : 62;
      case "tasknews": return 20;
      case "cardstrip": {
        const s = x.s, edge = (x.first ? 10 : s.gap ?? 8) + (x.last ? 10 : 0);
        const h = s.kind === "title" || s.kind === "text" ? 18 * lines(s.text, w)
          : s.kind === "detail" ? 12 + 16 * Math.min(s.clip ? 11 : Infinity, s.lines?.length ?? 1)
          : { head: 18, controls: 24, option: 32 + (s.desc ? 16 : 0), review: 31, input: 32 }[s.kind] ?? 24;
        return edge + h;
      }
      default: return 60;
    }
  }

  // One row of the conversation. Rows are drawn inside the list's layout: no handlers here,
  // clicks come through the list's on_item_click. A message's last row carries its actions in
  // a band below it, in a layer over the whole row that shows while the pointer is on the row:
  // the row's own hover, so it is always the message under the pointer (the list redraws as
  // the pointer moves, so the hover follows it), and its room is always kept, so nothing moves.
  row(x, t, pre = "", act = null) {
    const keep = this.keepIcons === x.bar?.of;
    // The band row: its pills always; the rest while the pointer is on it.
    const box = x.bar?.box ?? { top: 0, h: ACT_ROW };
    if (x.kind === "band") return div().relative().w_full().h(x.h)
      .child(this.bar(x.bar, t, x.h - box.top - box.h, false, act))
      .child(div().absolute().inset_0().opacity(keep ? 1 : 0).hover((s) => s.opacity(1)).child(this.bar(x.bar, t, x.h - box.top - box.h, true, act)));
    const el = this.rowBare(x, t, pre);
    if (!x.bar) return el;
    // The message's last row: the same actions drawn just below it, in the band row's place,
    // while the pointer is on the message (its row isn't clipped: see the list).
    return div().relative().w_full().child(el)
      .child(div().absolute().inset_0().opacity(keep ? 1 : 0).hover((s) => s.opacity(1)).child(this.bar(x.bar, t, -box.top - box.h, true, act)));
  }

  // A band's parts at barLayout()'s places: the hover ones (time, icons, the smiley) or the
  // pills, each drawn in its own layer, so the pills stay while the rest fades in and out.
  bar(bar, t, bottom, hover, act = null) {
    const done = this.copied === bar.id;
    const icon = (a) => div().size(ACT).flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_color(done && a === "copy" ? t.foreground : t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .child(svg(`mods/collie-chat/${done && a === "copy" ? "check" : ICONS[a]}.svg`).size(14));
    const pill = (p) => h_flex().w(PILL).h(PILL_H).gap(4).items_center().justify_center().rounded(PILL_H / 2).border_1().cursor_pointer()
      .when(p.you, (el) => el.bg(t.accent + "26").border_color(t.accent))
      .when(!p.you, (el) => el.border_color(t.border).hover((s) => s.bg(t.hover)))
      .child(div().text_size(13).child(p.emoji))
      .child(div().text_size(11.5).font_medium().text_color(p.you ? t.foreground : t.muted).child(String((p.you ? 1 : 0) + (p.agent ? 1 : 0))));
    const { parts } = this.barLayout(bar);
    return div().absolute().left(0).right(0).bottom(bottom).h(bar.box?.h ?? ACT_ROW)
      .children(parts.filter((p) => Boolean(p.hover) === hover).map((p) => {
        const part = div().absolute().top(0).bottom(0).left(p.x).w(p.w).flex().items_center()
          .when(bar.side === "user" && p.what === "time", (el) => el.justify_end());
        // The icons act on their own click: the band's hover layer sits over the row, and
        // relying on the row's click point made the first click land on nothing.
        if (act && p.what !== "time") part.on_click((_e, cx) => { cx.stop_propagation(); act(p.what, cx); cx.notify(); });
        return part.child(p.what === "time" ? div().pr(bar.side === "user" ? 4 : 0).pl(bar.side === "user" ? 0 : 4).text_size(11.5).text_color(t.dim).child(p.text)
          : p.pill ? pill(p.pill) : icon(p.what));
      }));
  }

  rowBare(x, t, pre = "") {
    // A readable column, centered when the pane is wide.
    // At a block's edge a row drops its outer room there: spaced() puts the gap between blocks.
    const col = (el, px = 18, py = 6) => h_flex().w_full().justify_center()
      .child(div().w_full().max_w(COLUMN + 2 * px).px(px).pt(x.top0 ? 0 : py).pb(x.bot0 ? 0 : py).child(el));
    const pad = (el) => col(el, 18, 7);
    // The person's words on the right in an accent tint; the agent's on the left, quieter.
    const most = Math.max(240, Math.floor(Math.min(this.width, COLUMN) * 0.8));
    const bubble = (text, faded) => h_flex().w_full().justify_end().child(
      // An accent tint under the normal text color: readable in light and dark themes (the
      // accent's own text color on the full accent was too faint on light accents).
      div().max_w(most).px(12).py(8).rounded(12).bg(t.accent + "33").border_1().border_color(t.accent + "4d")
        .text_color(t.foreground).when(faded, (el) => el.opacity(0.55))
        .child(this.selectableMarkdown(`${pre}chat-md-${x.id}`, this.findMark(typed(this.mentionsIn(text))) || " ", x.id, pre)));
    const theirs = (text) => h_flex().w_full().justify_start().child(
      div().max_w(most).px(12).py(8).rounded(12).bg(t.raised).text_color(t.foreground)
        // Folded: only the lines that show (shownLines()), as their own view
        .child(x.clip ? this.clipped(t.raised, x.clip, this.selectableMarkdown(`${pre}chat-md-fold-${x.id}`, this.findMark(this.mentionsIn(shownLines(text, x.clip, most - 24))) || " ", x.id, pre))
          : this.selectableMarkdown(`${pre}chat-md-${x.id}`, this.findMark(this.mentionsIn(text)) || " ", x.id, pre)));
    const fileLine = (label) => h_flex().gap(5).items_center().text_size(12).text_color(t.dim)
      .child(svg("mods/collie-chat/paperclip.svg").size(12).flex_none()).child(div().truncate().child(label));
    switch (x.kind) {
      case "end":
        return div().w_full().h(10);
      case "gap":
        return div().w_full().h(x.h);
      case "top":
        return pad(div().w_full().text_center().text_size(12).text_color(t.dim).child(WORDS.top));
      case "loading":
        return pad(div().w_full().text_center().text_size(12).text_color(t.dim).child(WORDS.loading));
      case "note":
        return pad(div().w_full().text_center().text_size(12).text_color(t.muted).child(x.text));
      case "user":
        return pad(v_flex().w_full().items_end().gap(3)
          .when(Boolean(x.from), (el) => el.child(div().text_size(12).text_color(t.dim).child(`From ${this.sender(x.from, x.text)}`)))
          .when(Boolean(x.text), (el) => el.child(bubble(x.text, false)))
          .when(x.images > (x.paths?.length ?? 0), (el) => el.child(fileLine(imagesLine(x.images)))));
      case "pending":
        return pad(v_flex().w_full().items_end().gap(3)
          .when(Boolean(x.text), (el) => el.child(bubble(x.text, !x.delivered || Boolean(x.failed))))
          .when(x.files?.length > 0, (el) => el.child(fileLine(x.files.join(", "))))
          .when(Boolean(x.failed), (el) => el.child(div().text_size(12).text_color(t.blocked).cursor_pointer().child(notSent(x.failed))))
          .when(!x.failed && x.late, (el) => el.child(div().text_size(12).text_color(t.dim).child(WORDS.late)))
          .when(!x.failed && Boolean(x.waiting), (el) => el.child(div().text_size(12).text_color(t.dim).child(x.waiting))));
      case "replyref":
        // The message this one answers, in one dim line above it.
        return col(h_flex().w_full().h(18).justify_end().child(h_flex().max_w(Math.floor(Math.min(this.width, COLUMN) * 0.6)).gap(5).items_center()
          .cursor_pointer().text_size(11.5).text_color(t.dim).hover((s) => s.text_color(t.muted))
          .child(svg("mods/collie-chat/reply.svg").size(12).flex_none())
          .child(div().min_w(0).truncate().child(x.to))), 18, 2);
      case "chips":
        return col(h_flex().w_full().h(24).gap(TASK_GAP).justify_end().children(x.tasks.map((k) => h_flex().w(TASK).h(22).flex_none().px(8).gap(6)
          .items_center().rounded(11).cursor_pointer().bg(t.accent + "26").border_1().border_color(t.accent + "4d").text_size(11.5)
          .hover((s) => s.bg(t.accent + "40"))
          .on_click((e, cx) => {
            cx.stop_propagation();
            if (this.press?.dragged || Date.now() - (this.press?.at ?? 0) > 400) return;
            this.openTask(k.id, k, cx);
          })
          .child(copyable(k.ref ?? `#${k.id}`, { size: 11.5, color: t.foreground, control: true }).on_selection_change((s) => this.noteSelection(k.id, s)))
          .child(div().min_w(0).child(copyable(k.title, { size: 11.5, color: t.muted, control: true }).on_selection_change((s) => this.noteSelection(k.id, s)).truncate())))), 18, 3);
      case "brief": {
        const open = this.opened.has(x.id);
        // Agent to agent, as a group chat (SHEP-12, SHEP-27): a message another agent sent ("Assistant on Mac mini ·
        // Home") or this one sent another ("Assistant → SHEP-4"). One quiet row like a news line: a speech bubble in the
        // accent, who (→ whom) a step stronger, its first words, its time; open, the sender's initial in place of the
        // icon and the whole message as a speech bubble from it, closed again from the same line.
        if (x.who) {
          const avatar = div().size(20).flex_none().rounded(10).flex().items_center().justify_center().text_size(10).font_semibold()
            .bg(x.to ? t.foreground + "1a" : t.accent + "2e").text_color(x.to ? t.muted : t.accent).child(initialOf(x.who));
          return col(v_flex().w_full().px(6).py(QUIET_PY).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
            .child(h_flex().h(20).gap(6).items_center().text_size(12).text_color(t.muted)
              .child(open ? avatar : svg("mods/collie-chat/message.svg").size(14).flex_none().text_color(t.accent))
              .child(div().flex_none().font_medium().text_color(t.foreground).child(x.who))
              .when(Boolean(x.to), (el) => el.child(svg("mods/collie-chat/arrow-right.svg").size(12).flex_none().text_color(t.dim))
                .child(div().flex_none().font_medium().text_color(t.foreground).child(x.to)))
              .child(div().flex_1().min_w(0).truncate().child(open ? "" : String(x.text ?? "").split("\n").find((l) => l.trim()) ?? ""))
              .when(x.at > 1e12, (el) => el.child(div().flex_none().text_color(t.dim).child(clock(x.at)))))
            .when(open, (el) => el.child(h_flex().w_full().pl(26).pt(6).pb(2).child(div().max_w(most).px(12).py(8).rounded(12).bg(t.raised)
              .text_size(13).text_color(t.foreground).child(this.selectableMarkdown(`${pre}chat-brief-${x.id}`, x.text || " ", x.id, pre))))), 12, 0);
        }
        return col(v_flex().w_full().px(6).py(QUIET_PY).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
          .child(h_flex().gap(6).items_center().text_size(12).text_color(t.dim)
            .child(svg(`mods/collie-chrome/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none())
            .child(div().flex_none().text_color(t.muted).child(x.label))
            .when(!open && !x.bare, (el) => el.child(div().flex_1().min_w(0).truncate().child(String(x.text ?? "").split("\n").find((l) => l.trim()) ?? ""))))
          .when(open, (el) => el.child(div().pl(18).pt(6).text_size(12.5).text_color(t.muted)
            .child(this.selectableMarkdown(`${pre}chat-brief-${x.id}`, literal(x.text) || " ", x.id, pre)))), 12, 0);
      }
      case "imgs":
        return col(h_flex().w_full().gap(THUMB_GAP).items_start().justify_end().when(Boolean(x.faded), (el) => el.opacity(0.55))
          .children(this.fitThumbs(x.paths).boxes.map((b) => this.shot(t, b).cursor_pointer())), 18, 4);
      case "think": {
        // A narration block: its own fold, closed by default; open, its text (selectable) sits under the line.
        const open = this.opened.has(x.id);
        return col(v_flex().w_full().px(6).py(QUIET_PY).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
          .child(h_flex().gap(6).items_center().text_size(12).text_color(t.dim)
            .child(svg(`mods/collie-chrome/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none())
            .child(div().flex_none().text_color(t.muted).child("Thinking"))
            .when(!open, (el) => el.child(div().flex_1().min_w(0).truncate().child(String(x.text ?? "").split("\n").find((l) => l.trim()) ?? ""))))
          .when(open, (el) => el.child(div().pl(18).pt(6).text_size(12.5).text_color(t.muted)
            .child(this.selectableMarkdown(`${pre}chat-think-${x.id}`, x.text || " ", x.id, pre)))), 12, 0);
      }
      case "agent":
        return pad(theirs(x.text));
      case "codehead": {
        const done = this.copied === x.id;
        return col(h_flex().w_full().h(28).pl(12).pr(4).items_center().rounded_t(8).bg(t.surface).border_1().border_b(0).border_color(t.border)
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(x.lang || "code"))
          .child(h_flex().h(22).px(6).gap(5).items_center().rounded(6).cursor_pointer().text_size(12).text_color(done ? t.foreground : t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .child(svg(`mods/collie-chat/${done ? "check" : "copy"}.svg`).size(12).flex_none()).child(done ? "Copied" : "Copy")), 18, 0).pt(x.top0 ? 0 : 6);
      }
      case "code": {
        // folded, only the lines that show and one under the fade (as shownLines())
        const all = x.code.split("\n");
        const shown = (x.clip ? all.slice(0, Math.ceil(x.clip / 19) + 1) : all).join("\n");
        // A fence longer than any backtick run in the code keeps the block intact.
        const tick = Math.max(0, ...(shown.match(/`+/g) ?? []).map((s) => s.length));
        const fence = "`".repeat(Math.max(3, tick + 1));
        const info = String(x.lang || "").replace(/[`\r\n]/g, "").trim();
        const block = this.selectableMarkdown(`${pre}chat-code-${x.id}`, `${fence}${info}\n${shown}\n${fence}`, x.id, pre)
          .font_family(settings().font_family ?? "JetBrains Mono").text_size(12.5);
        return col(div().w_full().px(12).py(8).rounded_b(8).bg(t.surface).border_1().border_color(t.border).overflow_hidden()
          .font_family(settings().font_family ?? "JetBrains Mono").text_size(12.5).text_color(t.foreground)
          .child(x.clip ? this.clipped(t.surface, x.clip, block) : block), 18, 0).pb(x.bot0 ? 0 : 6);
      }
      case "queued":
        // In Claude Code's own queue (#662): "Queued · it reads it at its next step", and Send now (clickRow()):
        // its Ctrl+Enter takes it at once, mid-turn. Sending… while it presses; why not, if it couldn't.
        return col(h_flex().w_full().h(22).justify_end().gap(4).items_center().text_size(12).text_color(t.dim)
          .child(div().min_w(0).truncate().child(WORDS.inQueue))
          .when(this.kind === "claude", (el) => el.child("·").child(this.steering
            ? div().flex_none().child(this.steering === true ? "Sending…" : this.steering)
            : div().flex_none().cursor_pointer().font_medium().text_color(t.muted).hover((st) => st.text_color(t.foreground)).child(WORDS.sendNow))), 18, 2);
      case "fold":
        // Show more / Show less, under the reply's bubble, in line with its words (clickRow()).
        return col(h_flex().w_full().h(22).pl(12).child(h_flex().h(22).gap(4).items_center().cursor_pointer()
          .text_size(12.5).font_medium().text_color(t.muted).hover((s) => s.text_color(t.foreground))
          .child(x.open ? WORDS.showLess : WORDS.showMore)
          .child(svg(`mods/collie-chat/chevron-${x.open ? "up" : "down"}.svg`).size(14).flex_none())), 18, 2);
      case "day":
        return col(div().w_full().text_center().text_size(12).font_medium().text_color(t.dim).child(x.text), 18, 0);
      case "cardstrip":
        // One strip of a card waiting on the person (strips.js): its presses come through
        // clickRow(), by where they were.
        return col(strips.strip(t, x.s, x.first, x.last, pre), 18, 0);
      case "pilot":
        // An Autopilot wake: why it woke and, once it shows, how it went; quiet, as a closed ask.
        return col(h_flex().w_full().py(QUIET_PY).gap(6).items_center().text_size(12).text_color(t.dim)
          .child(svg("mods/collie-chat/rocket.svg").size(12).flex_none())
          .child(div().min_w(0).truncate().child(x.text)), 18, 0);
      case "askend":
        // A closed ask: what it asked and how it went, quiet (the card itself is gone).
        return col(h_flex().w_full().py(QUIET_PY).gap(6).items_center().text_size(12).text_color(t.dim)
          .child(svg("mods/collie-chat/check.svg").size(12).flex_none())
          .child(div().min_w(0).truncate().child(x.text)), 18, 0);
      case "tasknews": {
        // A task's news line (newsLines()): its mark, the id, what happened, then its words, dim;
        // a needs-you line still waiting in red. The whole line opens it in the Inbox (clickRow()).
        const mark = taskDot(x.mark === "ready" ? "ready" : x.mark === "done" ? "done"
          : x.mark === "needs" ? "needs" : x.mark === "started" ? "working" : "queued");
        return col(h_flex().w_full().px(6).py(QUIET_PY).gap(6).items_center().rounded(RADIUS.card).cursor_pointer()
          .text_size(TEXT.label).text_color(t.dim).hover((s) => s.bg(t.hover))
          .child(h_flex().w(14).h(14).flex_none().items_center().justify_center().child(mark))
          .child(div().flex_none().font_medium().text_color(t.muted).child(x.ref))
          .child(div().flex_none().text_color(t.muted).child(x.what))
          .when(Boolean(x.text), (el) => el.child(div().flex_none().child("·")).child(div().flex_1().min_w(0).truncate().child(x.text)))
          .when(!x.text, (el) => el.child(div().flex_1())), 12, 0);
      }
      case "ask":
        // Red while its dialog is open; once it's gone (answered, or closed without an answer), calm.
        return pad(v_flex().w_full().gap(4).px(12).py(10).rounded(10).border_1().border_color(t.border)
          .child(div().text_size(12).font_medium().text_color(x.closed ? t.dim : t.blocked)
            .child(x.closed === "answered" ? WORDS.askedAnswered : x.closed ? WORDS.askedClosed : WORDS.asked))
          .child(div().text_color(x.closed ? t.muted : t.foreground).child(this.selectableMarkdown(`${pre}chat-md-${x.id}`, x.text, x.id, pre))));
      case "error":
        return pad(div().w_full().text_size(12.5).text_color(t.blocked).child(x.text));
      case "tools": {
        const open = this.opened.has(x.id);
        return col(v_flex().w_full().px(6).py(QUIET_PY).rounded(7).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .child(h_flex().gap(6).items_center().text_size(12).text_color(t.dim)
            .child(svg(`mods/collie-chrome/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none())
            .child(div().flex_1().min_w(0).truncate().child(summary(x.steps))))
          .when(open, (el) => el.child(v_flex().pl(18).pt(4).pb(2).gap(3).text_size(12).text_color(t.muted)
            .children(x.steps.flatMap((s) => {
              const out = this.results.get(s.id);
              return [...s.line.split("\n").map((line) => div().truncate().child(line)),
                ...(out ? [v_flex().ml(2).mb(3).pl(8).border_l(1).border_color(t.border).text_size(11.5).text_color(t.dim)
                  .children(out.split("\n").map((l) => div().truncate().child(l || " ")))] : [])];
            })))), 12, 0);
      }
    }
    return div();
  }

  // A folded reply's first `h` px of `el`, fading out into `bg` (its bubble's color).
  clipped(bg, h, el) {
    const fade = [0.3, 0.55, 0.8, 0.95];
    return div().relative().w_full().max_h(h).overflow_hidden().child(el)
      .child(v_flex().absolute().left(0).right(0).bottom(0).children(fade.map((o) => div().w_full().h(8).bg(bg).opacity(o))));
  }

  // A settled text selection in one row: remembered for right-click and for copying after the
  // row scrolls out of the drawn window. `null` only clears the row that owned the selection.
  noteSelection(rowId, selection) {
    const text = typeof selection?.text === "string" ? selection.text : "";
    if (!text.trim()) {
      if (this.selection?.rowId === rowId) this.selection = null;
      return;
    }
    const same = this.selection?.rowId === rowId && this.selection.text === text;
    this.selection = { rowId, text };
    rememberSelection(selection);
    // A right press may clear the view's selection before copyRow() sees it; keep the row's
    // latest selection until the next left press or a newer selection elsewhere.
    this.lastSelection = { rowId, text };
    // A new settled selection means this press was a drag, not a click on the row; a view
    // re-reporting the same selection does not consume the press.
    if (!same && this.press) this.press.dragged = true;
  }

  // A selectable Markdown view: a settled selection names its row. The offscreen measuring
  // copies (ids starting with m-) stay selectable but register no handler.
  selectableMarkdown(id, markdown, rowId, pre = "") {
    const view = TextView.markdown(id, markdown).selectable(true);
    if (String(pre).startsWith("m-")) return view;
    return view.on_selection_change((selection) => this.noteSelection(rowId, selection));
  }

  // A secondary press on a row: its words to the clipboard, or the text selected in it. This
  // copies a message without hunting for its band's icon. A reply copies its whole text, a
  // code block its code.
  copyRow(key, rows, cx) {
    const row = rows.find((r) => r.id === key);
    const chosen = this.selection?.rowId === key ? this.selection.text
      : this.lastSelection?.rowId === key ? this.lastSelection.text : null;
    const text = chosen || row?.bar?.target || row?.code || (typeof row?.text === "string" ? row.text : "");
    if (!text) return;
    this.copy(text, row?.bar?.id ?? row?.id ?? key, cx);
    toast({ title: "Copied", body: chosen ? "Selected text" : `${text.split("\n").length} lines`, level: "info" });
    cx.notify();
  }

  // A right release the TextView consumed before the row heard it (a selection is cleared on
  // the press): copy the settled selection once, as the row's own right press would.
  copySettledSelection(cx) {
    const chosen = this.selection ?? this.lastSelection;
    const text = chosen?.text ?? rememberedSelection();
    if (!text) return false;
    this.copy(text, chosen?.rowId ?? "shared", cx);
    cx.notify();
    return true;
  }

  // A press on a row: open a tools row, copy a code block, or a message action.
  clickRow(key, rows, cx, sizes) {
    const row = rows.find((r) => r.id === key);
    if (!row) return;
    const selectable = row.kind === "brief" || row.kind === "think" ? this.opened.has(row.id) : TEXT_ROWS.has(row.kind);
    if (this.press?.dragged && selectable) return; // selecting text is not a click on the row
    const bar = this.hitBar(row);
    if (bar) { this.act(row.bar, bar, cx); cx.notify(); return; }
    if (row.kind === "tools") {
      if (this.opened.has(key)) this.opened.delete(key);
      else { this.opened.add(key); this.loadResults(row, cx); }
    } else if (row.kind === "codehead") this.copy(row.code, row.id, cx);
    else if (row.kind === "queued" && this.kind === "claude" && !this.steering) this.sendQueuedNow(cx);
    else if (row.kind === "pending" && row.failed) { const p = this.pending.find((x) => x.id === row.id); if (p?.msg) this.retry(p, cx); }
    else if (row.kind === "tasknews") this.openTask(row.taskId, row.task);
    else if (row.kind === "cardstrip") {
      // Which of the strip's controls the press was on (rows take no handlers: strips.js hit()).
      const c = strips.hit(row.s, this.press?.x, strips.innerOf(this.edges()), this.cardW);
      if (row.ask) row.owner?.pressed(row.ask);
      if (c?.kind === "input") (c.state ?? null)?.focus();
      else c?.fn?.(cx);
    }
    else if (row.kind === "brief" || row.kind === "think") { if (this.opened.has(key)) this.opened.delete(key); else this.opened.add(key); }
    else if (row.kind === "fold") {
      // Only on its words (as rowBare() draws them: the column's edge, the bubble's padding in).
      const off = (this.press?.x ?? -1) - this.edges().left - 12;
      if (off >= -4 && off <= 100) this.toggleFold(row, rows);
    }
    else if (row.kind === "replyref") {
      this.goTo(row.to, row.of, rows);
      // The light goes out natively: its target flips once, the transition does the rest.
      cx.timer.after(80, (cx) => { if (this.flash) { this.flash.on = false; cx.notify(); } });
      cx.timer.after(1400, (cx) => { this.flash = null; cx.notify(); });
    } else if (row.kind === "chips") {
      const off = this.edges().right - (this.press?.x ?? -1);
      const j = Math.floor(off / (TASK + TASK_GAP));
      const k = row.tasks[row.tasks.length - 1 - j];
      if (off >= 0 && off % (TASK + TASK_GAP) <= TASK && k) this.openTask(k.id);
    }
    else if (row.kind === "imgs") {
      // Right-aligned thumbnails: which one the press was on (rows take no handlers of their own).
      const x = this.press?.x;
      const off = x === undefined ? -1 : this.edges().right - x;
      const boxes = this.fitThumbs(row.paths).boxes;
      for (let i = boxes.length - 1, edge = 0; i >= 0 && off >= 0; edge += boxes[i].w + THUMB_GAP, i--)
        if (off >= edge && off <= edge + boxes[i].w) { this.openImages(row.paths, i); break; }
    }
    cx.notify();
  }

  // What the agent says it waits for (its status report), e.g. "Do you prefer tea or coffee? (Tea · Coffee)".
  asking() {
    const msg = reportMsg(terminals().find((x) => x.address === this.addr));
    return msg ? msg.replace(/^answer:\s*/i, "").trim() : null;
  }

  // ---- what sits under the conversation -----------------------------------------------------

  statusLine(t, st) {
    // A card asks (in the timeline, where it appeared): nothing under the conversation repeats it.
    if (this.asks.length || this.sasks?.some((a) => !a.kept) || (this.addr && openCard(this.addr))) return null;
    // The agent this chat is starting, before it says anything.
    if ((this.phase === "starting" || this.phase === "finding") && this.role && this.pending.length) {
      return h_flex().id("chat-status").flex_none().w_full().max_w(COLUMN + 36).mx_auto().h(30).px(18).gap(8).items_center().text_size(12).text_color(t.muted)
        .child(svg("mods/collie-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
        .child(div().flex_1().min_w(0).truncate().child(`Starting the ${this.role === "assistant" ? "Assistant" : this.role}…`));
    }
    if (st === "working") {
      // What it is doing, in plain words, for how long, and Stop. The line has the composer box's
      // edges (same width and padding), so Stop's right edge is the box's.
      const secs = Math.max(0, Math.floor((Date.now() - (this.workingSince ?? Date.now())) / 1000));
      // (core/chat-view.js: the web app's working line says the same)
      const report = reportMsg(terminals().find((x) => x.address === this.addr));
      const doing = this.stopping ? WORDS.stopping : doingWords(this.conv, report) ?? WORDS.working;
      // Only waiting (hc wait, a sleep, a monitor, a helper it waits on): calm, no spinner; a
      // message wakes it (or comes in at once).
      const waiting = this.waitingNow() && !this.stopping;
      return h_flex().id("chat-status").flex_none().w_full().max_w(COLUMN + 28).mx_auto().h(30).px(14).gap(8).items_center().text_size(12).text_color(t.muted)
        .when(waiting, (el) => el.child(svg("mods/collie-chat/clock.svg").size(12).flex_none().text_color(t.dim)))
        .when(!waiting, (el) => el.child(svg("mods/collie-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .child(div().flex_1().min_w(0).truncate().child(doing))
        .child(div().flex_none().font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5).text_color(t.dim)
          .child(elapsed(secs)))
        .child(h_flex().id("chat-stop").h(22).px(8).gap(6).flex_none().items_center().rounded(6).border_1().border_color(t.input)
          .text_size(12).text_color(t.muted)
          .when(this.stopping, (el) => el.opacity(0.45))
          .when(!this.stopping, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); this.stop(cx); }))
          .child(svg("mods/collie-chat/stop-chip.svg").size(8).flex_none())
          .child(div().child("Stop"))
          .child(div().text_size(11).text_color(t.dim).child("Esc")));
    }
    if (st === "blocked") {
      return div().flex_none().w_full().max_w(COLUMN + 28).mx_auto().px(14).pt(6).child(h_flex().px(12).py(10).gap(10).items_center().rounded(10)
        .bg(t.surface).border_1().border_color(t.border)
        .child(div().size(8).flex_none().rounded(4).bg(t.blocked))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().font_medium().text_color(t.foreground).child(WORDS.needsYou))
          .child(div().text_size(12).text_color(t.muted).child(this.asking() ?? WORDS.askingInTerminal)))
        .child(this.button("chat-open-terminal", WORDS.openTerminal,"mods/collie-chrome/terminal.svg", "primary", t, () => this.toTerminal())));
    }
    return null;
  }

  // The agent's helpers that are busy: its CLI's own (Claude Code's helpers launched and not
  // finished, Codex's spawned agents) count as working; Herdr's (terminals it started with hc:
  // their parent is this agent) count when they report working or blocked. Idle or finished
  // helpers, and programs that report nothing, don't count.
  helpers() {
    // Only the CLI's own subagents (Claude Code's Agent/Task runs, Codex's spawned agents), from
    // its log. Agents it started with hc are terminals Herdr already lists under it in the
    // Agents sidebar, so they aren't repeated here.
    return (this.conv?.running?.() ?? []).map((h) => ({ label: h.desc, at: h.at }));
  }

  // Only waiting: its current call is itself a wait (hc wait, a sleep, a monitor, wait_agent, a
  // helper it waits on). Helpers merely existing don't make it wait.
  waitingNow() {
    return Boolean(this.conv?.waiting);
  }

  // What the agent left running in the background (its shells and watchers, core/bg-jobs.js):
  // live while its agent is, none once it ended or this chat only shows its log.
  jobs() {
    if (!this.conv || this.phase !== "ready" || this.ended || !KINDS[this.kind]) return [];
    return this.bgJobs.list(this.kind, this.conv);
  }

  // Runs a shell script on the agent's machine (core/bg-jobs.js: its first argument is $0).
  runThere(script, args) {
    return exec("sh", ["-c", script, ...args], { on: this.machine });
  }

  // A look at the agent's processes when one is due, and the open row's last lines again.
  async lookJobs(cx) {
    const pid = this.t?.foreground?.pid;
    if (!pid || !this.conv || this.phase !== "ready") return;
    const jobs = this.bgJobs;
    if (jobs.due(this.kind, this.conv) && await jobs.look((s, a) => this.runThere(s, a), this.kind, pid, this.conv)) cx.notify();
    const open = this.jobs().find((j) => j.id === this.jobOpen);
    if (this.jobOpen && !open) { this.jobOpen = null; cx.notify(); }
    if (open?.path) {
      const text = await jobs.output((s, a) => this.runThere(s, a), open);
      if (text !== null && text !== this.jobOut.get(open.id)) { this.jobOut.set(open.id, text); cx.notify(); }
    }
  }

  // Stop on an open row: its processes end; its CLI then tells the agent, as when it stops one.
  stopJob(job, cx) {
    const pid = this.t?.foreground?.pid;
    if (!pid || this.jobStopping.has(job.id)) return;
    this.jobStopping.add(job.id);
    const jobs = this.bgJobs;
    cx.spawn(async (cx) => {
      await jobs.stop((s, a) => this.runThere(s, a), this.kind, pid, job).catch(() => {});
      this.jobStopping.delete(job.id);
      if (this.jobOpen === job.id) this.jobOpen = null;
      cx.notify();
    });
  }

  // Above the box: the CLI's subagents at work, then its background shells and watchers, at most one
  // row of each kind (SHEP-92, as the web's): one shows as its own row (an icon, its name, how long),
  // two or more as one row ("3 background processes", their shared state, the newest's name) that
  // opens in place to the list of them. A shell's or watcher's row opens to its command, what it
  // printed last (Claude Code's), and Stop.
  // Shepherdr settings' "Helpers above the chat box" off (shared "collie-chat.helpers" false): no subagents.
  background(t, st, rcx) {
    const now = Date.now();
    // its own helper agents in herdr first (SHEP-54: a reviewer it started as its hc child), then the CLI's
    const allKids = shared("collie-chat.helpers") === false || this.phase === "ended" ? [] : subagentsOf(terminals(), this.addr, now).map((k) => ({ ...k, kind: "child", id: `c:${k.address}`, label: k.title }));
    const shown = [...allKids, ...(shared("collie-chat.helpers") === false ? [] : this.helpers().map((h) => ({ ...h, kind: "agent" }))), ...this.jobs()];
    if (!shown.length) return null;
    const ago = (at) => {
      if (!at) return "";
      const s = Math.max(0, Math.floor((now - at) / 1000));
      return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
    };
    const mono = settings().font_family ?? "JetBrains Mono";
    const age = (h) => div().flex_none().font_family(mono).text_size(11.5).text_color(t.dim).child(ago(h.at));
    const row = (h, i) => {
      if (h.kind === "child") return this.subagentRow(h, t, age, rcx);
      if (h.kind === "agent") return h_flex().id(`helper-${i}`).w_full().h(24).px(6).gap(8).items_center().text_size(12)
        .child(svg("mods/collie-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(h.label))
        .child(age(h));
      const on = this.jobOpen === h.id;
      const head = h_flex().id(`job-${h.id}`).w_full().h(24).px(6).gap(8).items_center().rounded(6).cursor_pointer().text_size(12)
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.jobOpen = on ? null : h.id;
          cx.notify();
          if (!on) cx.spawn(async (cx) => this.lookJobs(cx));
        })
        .child(svg(h.kind === "monitor" ? "mods/collie-chat/eye.svg" : "mods/collie-chrome/terminal.svg").size(12).flex_none().text_color(t.working))
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(h.label))
        .child(age(h))
        .child(svg(on ? "mods/collie-chat/chevron-up.svg" : "mods/collie-chat/chevron-down.svg").size(12).flex_none().text_color(t.dim));
      if (!on) return head;
      const out = this.jobOut.get(h.id);
      const lines = out === undefined ? null : out.split("\n").slice(-8).map((l) => (l.length > 200 ? l.slice(0, 199) + "…" : l));
      const stopping = this.jobStopping.has(h.id);
      return v_flex().w_full().child(head)
        .child(v_flex().w_full().pl(26).pr(6).pt(4).pb(6).gap(6)
          .child(div().w_full().font_family(mono).text_size(11.5).text_color(t.muted).child(h.cmd.length > 300 ? h.cmd.slice(0, 299) + "…" : h.cmd))
          .when(Boolean(h.path), (el) => el.child(v_flex().w_full().px(8).py(6).rounded(6).bg(t.surface).border_1().border_color(t.border)
            .font_family(mono).text_size(11.5).text_color(t.dim)
            .children(lines === null ? [div().child("Loading…")] : lines.length && lines.some(Boolean) ? lines.map((l) => div().w_full().truncate().child(l || " ")) : [div().child("(no output)")])))
          .child(h_flex().child(stopping
            ? h_flex().h(28).px(10).items_center().text_size(12.5).text_color(t.dim).child(WORDS.stopping)
            : this.button(`job-stop-${h.id}`, "Stop", "mods/collie-chat/stop.svg", "secondary", t, (cx) => this.stopJob(h, cx)))));
    };
    // two or more of a kind: one row, opening in place to each of them
    this.groupOpen ??= {};
    const group = (g) => {
      const on = Boolean(this.groupOpen[g.kind]);
      const icon = g.kind === "proc" ? svg("mods/collie-chrome/terminal.svg").size(12).flex_none().text_color(t.working)
        : g.status === "working" ? svg("mods/collie-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)
        : g.status === "needs" ? div().size(6).mx(3).flex_none().rounded(3).bg(red(t))
        : svg("mods/collie-chat/check.svg").size(12).flex_none().text_color(t.dim);
      const head = h_flex().id(`bg-group-${g.kind}`).w_full().h(24).px(6).gap(8).items_center().rounded(6).cursor_pointer().text_size(12)
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.groupOpen[g.kind] = !on; cx.notify(); })
        .child(icon)
        .child(div().flex_none().font_medium().text_color(t.foreground).child(g.words))
        .when(g.kind === "sub", (el) => el.child(div().flex_none().text_color(g.status === "needs" ? red(t) : t.dim).child(subagentWord(g.status))))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(g.newest.label ?? ""))
        .child(age(g.newest.ended ? { at: Date.now() - (g.newest.ended - g.newest.at) } : g.newest))
        .child(svg(on ? "mods/collie-chat/chevron-up.svg" : "mods/collie-chat/chevron-down.svg").size(12).flex_none().text_color(t.dim));
      if (!on) return head;
      return v_flex().w_full().child(head).child(v_flex().w_full().pl(20).pt(2).children(g.items.map((h) => row(h, shown.indexOf(h)))));
    };
    return v_flex().flex_none().w_full().max_w(COLUMN + 28).mx_auto().px(14).pt(4)
      .children(bgGroups(shown).map((g) => (g.words ? group(g) : row(g.items[0], shown.indexOf(g.items[0])))));
  }

  // One subagent over the box (SHEP-54), as the web's: its status (a spinner at work, red asking, a check once done),
  // "Reviewer · Codex", its state in words and how long. It opens to what it does now and "Open its chat": its own
  // conversation in a dialog (a view only, as a task's thread), where the person can watch or talk to it.
  subagentRow(h, t, age, rcx) {
    // one that ended keeps its row a while, done, but no longer opens: its log is found by its running process
    const on = this.jobOpen === h.id && !h.ended;
    const word = subagentWord(h.status);
    const icon = h.status === "working" ? svg("mods/collie-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)
      : h.status === "needs" ? div().size(6).mx(3).flex_none().rounded(3).bg(red(t))
      : svg("mods/collie-chat/check.svg").size(12).flex_none().text_color(t.dim);
    const head = h_flex().id(`sub-${h.address}`).w_full().h(24).px(6).gap(8).items_center().rounded(6).cursor_pointer().text_size(12)
      .when(on, (el) => el.bg(t.hover))
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); if (h.ended) return; this.jobOpen = on ? null : h.id; if (!on) this.subagentWords(h.address, cx); cx.notify(); })
      .child(icon)
      .child(div().min_w(0).truncate().font_medium().text_color(t.foreground).child(h.label))
      .child(div().flex_none().text_color(h.status === "needs" ? red(t) : t.dim).child(word))
      .child(div().flex_1())
      .child(age(h.ended ? { at: h.ended } : { at: h.since ?? h.at }))
      .child(h.ended ? div().size(12).flex_none() : svg(on ? "mods/collie-chat/chevron-up.svg" : "mods/collie-chat/chevron-down.svg").size(12).flex_none().text_color(t.dim));
    if (!on) return head;
    const k = terminals().find((x) => x.address === h.address);
    const now = typeof k?.status === "object" ? k.status?.msg : null;
    // its last words, from its own log (read when opened, again every few seconds while open: subagentWords)
    const said = this.subSaid?.get(h.address);
    if (rcx && !this.subPulling?.has(h.address) && Date.now() - (this.subAt?.get(h.address) ?? 0) > 4000) this.subagentWords(h.address, rcx);
    return v_flex().w_full().child(head)
      .child(v_flex().w_full().pl(26).pr(6).pt(4).pb(6).gap(6)
        .children(said === undefined ? [div().text_size(12).text_color(t.dim).child("Loading…")]
          : said.map((w) => div().w_full().pl(8).border_l(2).border_color(t.border).text_size(12).text_color(t.muted).child(w.length > 400 ? w.slice(0, 399) + "…" : w)))
        .when(Boolean(now) || (said !== undefined && !said.length), (el) => el.child(div().w_full().truncate().text_size(11.5).text_color(t.dim).child(now || "Nothing said yet.")))
        .child((() => {
          const label = WORDS.subOpen;
          // Mouse-down as well as click: a row inside the scroll list can swallow click delivery.
          const act = (e, cx) => {
            cx.stop_propagation();
            openOverlay({ mod: "collie-chat", kind: "dialog", width: 760, height: 0.85, props: { terminal: h.address, thread: true, title: h.label } });
            cx.notify();
          };
          return h_flex().id(`sub-open-${h.address}`).h(28).flex_none().gap(6).items_center().rounded(7).cursor_pointer().text_size(12.5).font_medium()
            .pl(7).pr(10).border_1().border_color(t.input).bg(t.background).text_color(t.foreground).hover((s) => s.bg(t.hover))
            .on_mouse_down("left", act).on_click(act)
            .child(svg("mods/collie-chat/arrow-right.svg").size(14).flex_none()).child(label);
        })()));
  }

  // A subagent's last two messages, from its own session log (core/chat-reader.js, as the web's service reads it).
  subagentWords(addr, cx) {
    this.subSaid ??= new Map(); this.subPulling ??= new Set(); this.subAt ??= new Map(); this.subReaders ??= new Map();
    this.subPulling.add(addr);
    this.subAt.set(addr, Date.now());
    const machine = addr.includes("/") ? addr.split("/")[0] : null;
    let r = this.subReaders.get(addr);
    if (!r) this.subReaders.set(addr, (r = new ChatReader({ sh: (script, args, on) => exec("sh", ["-c", script, ...args], { on: on ?? machine }) }, addr)));
    cx.spawn(async (cx) => {
      try {
        const got = await hc(["get", addr, "--json"]).then((x) => JSON.parse(x.stdout || "{}")).catch(() => null);
        if (got) await r.locate(got);
        await r.pull();
        const items = r.conv?.items ?? [];
        this.subSaid.set(addr, items.filter((x) => x.kind === "agent" && x.text).slice(-2).map((x) => norm(x.text)));
      } catch { this.subSaid.set(addr, []); }
      this.subPulling.delete(addr);
      cx.notify();
    });
  }

  // Held messages, each with Edit and Cancel; they go once the agent is free.
  queued(t) {
    if (!this.queue.length) return null;
    const ghost = (id, label, fn) => h_flex().id(id).h(22).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(12).font_medium()
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); cx.notify(); })
      .child(label);
    return v_flex().flex_none().w_full().max_w(COLUMN + 28).mx_auto().px(14).pt(6).gap(4).children(this.queue.map((m) =>
      h_flex().id(`queued-${m.id}`).w_full().h(40).pl(10).pr(4).gap(8).items_center().rounded(8).border_1().border_color(t.border).bg(t.background)
        .child(svg("mods/collie-chat/clock.svg").size(14).flex_none().text_color(t.dim))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_size(12.5).text_color(t.foreground).child(m.label ?? (m.text || m.files.map((f) => f.name).join(", "))))
          .child(div().truncate().text_size(12).text_color(t.dim).child(WORDS.queued)))
        .child(ghost(`queued-now-${m.id}`, WORDS.sendNow,(cx) => this.sendQueued(m, cx)))
        .child(ghost(`queued-edit-${m.id}`, "Edit", (cx) => this.editQueued(m, cx)))
        .child(div().id(`queued-x-${m.id}`).size(22).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); this.queue = this.queue.filter((x) => x !== m); this.saveSoon(cx); cx.notify(); })
          .child(svg("mods/collie-chat/x.svg").size(12)))));
  }

  // The "/" list: the agent's commands that match what is typed.
  slashList(t, list) {
    if (!list.length) return null;
    const sel = Math.min(this.slashSel, list.length - 1);
    return v_flex().w_full().p(4).gap(1).border_b(1).border_color(t.border).children(list.map((c, i) =>
      h_flex().id(`slash-${c.key ?? c.name}`).h(28).px(8).gap(10).items_center().rounded(6).cursor_pointer()
        .when(i === sel, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.pick(c, cx); })
        .child(div().flex_none().text_size(12.5).font_medium().text_color(t.foreground).child(c.task || c.space ? c.name : `/${c.name}`))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(c.task ? t.muted : t.dim).child(c.about))
        .when(Boolean(c.state), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(c.state)))));
  }

  // Files waiting to go: small tiles above the box, each removable.
  tiles(t) {
    if (!this.files.length && !this.quote) return null;
    return v_flex().w_full().px(10).pt(8).gap(6)
      .when(Boolean(this.quote), (el) => el.child(h_flex().w_full().h(24).pl(4).gap(6).items_center()
        .child(svg("mods/collie-chat/reply.svg").size(12).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(norm(this.quote.text)))
        .child(div().id("quote-x").size(22).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); this.quote = null; this.saveSoon(cx); cx.notify(); })
          .child(svg("mods/collie-chat/x.svg").size(12)))))
      .when(this.files.length > 0, (el) => el.child(div().flex().flex_wrap().gap(8).pt(2).children(this.files.map((f, i) => {
        const imgs = this.files.filter((x) => x.image).map((x) => x.path);
        const tile = f.image
          ? this.thumb(t, f.path).id(`file-${i}`).cursor_pointer()
            .on_click((_e, cx) => { cx.stop_propagation(); this.openImages(imgs, imgs.indexOf(f.path)); })
          // Not an image: a tile of the same size with its icon and a short name.
          : v_flex().id(`file-${i}`).size(THUMB).flex_none().px(4).gap(3).items_center().justify_center().rounded(8)
            .border_1().border_color(t.border).bg(t.surface)
            // A pasted text opens to read.
            .when(Boolean(f.text), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); this.openText(f); }))
            .child(svg("mods/collie-chat/file.svg").size(16).flex_none().text_color(t.dim))
            .child(div().w_full().text_center().truncate().text_size(10.5).text_color(t.muted).child(f.name));
        return div().relative().flex_none().child(tile)
          .child(div().id(`file-x-${i}`).absolute().top(-6).right(-6).size(18).flex().items_center().justify_center().rounded(9).cursor_pointer()
            .bg(t.popover).border_1().border_color(t.border).text_color(t.muted).hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); attach.drop(f); this.files = this.files.filter((x) => x !== f); this.saveSoon(cx); cx.notify(); })
            .child(svg("mods/collie-chat/x.svg").size(10)));
      }))));
  }

  // An image as a THUMB-sized square, cropped to fill it (attach.cover); a quiet square until its
  // size is known (needViews).
  thumb(t, path) {
    const v = this.views[path];
    const box = div().relative().size(THUMB).flex_none().rounded(8).overflow_hidden().bg(t.raised);
    const edge = div().absolute().inset_0().rounded(8).border_1().border_color(t.foreground + "1a");
    if (!v) return box.child(edge);
    const c = attach.cover(v.w, v.h, THUMB);
    return box.child(image(v.rel).absolute().left(c.left).top(c.top).w(c.w).h(c.h)).child(edge);
  }

  // Thumbnails under a message: each image whole, its shape kept, fitted in THUMB_ONE or
  // THUMB_MANY, never above its own size, all shrunk together when the row would pass the
  // column. A quiet box until its size is known. { boxes: [{ path, w, h }], h: the row's height }.
  fitThumbs(paths) {
    // core/chat-view.js: the web app's chat sizes them the same way.
    const { left, right } = this.edges();
    const fit = fitThumbs(paths.map((p) => this.views[p] ?? null), right - left);
    return { boxes: fit.boxes.map((b, i) => ({ ...b, path: paths[i] })), h: fit.h };
  }

  // One of those: the whole image, rounded, a faint edge drawn over it.
  shot(t, b) {
    const v = this.views[b.path];
    return div().relative().w(b.w).h(b.h).flex_none().rounded(8).overflow_hidden().bg(t.raised)
      .when(Boolean(v), (el) => el.child(image(v.rel).size_full()))
      .child(div().absolute().inset_0().rounded(8).border_1().border_color(t.foreground + "1a"));
  }

  // The images the chat shows, linked where image() can load them, with their sizes. Asked once each.
  needViews(paths, cx) {
    const want = [...new Set(paths)].filter((p) => p && !this.views[p] && !this.viewAsked.has(p));
    if (!want.length) return;
    for (const p of want) this.viewAsked.add(p);
    // Asked from render: start it right after.
    cx.timer.after(0, (cx) => cx.spawn(async (cx) => {
      Object.assign(this.views, await attach.viewable(want));
      cx.notify();
    }));
  }

  // This chat pane in the window ({ x, y, width, height }), from the press that opens something
  // over it (the viewers: images, text, artifacts); null before any press.
  paneArea() {
    const p = this.pressWin, local = this.press;
    if (!p || local?.x === undefined) return null;
    return { x: p.x - local.x, y: p.y - (local.y ?? 0), width: Math.round(this.width), height: Math.round(this.height ?? 700) };
  }

  // Where this chat is and whether its box has the keyboard, for Ctrl+K's artifacts (artview.js
  // chatArea()): its pane's, or "thread" for a thread's chat in a dialog. The area is noted
  // when the pointer's event bounds say it moved or resized (b), forgotten on a resize (null).
  areaKey() { return this.thread ? "thread" : this.myPane(); }

  noteArea(b) {
    if (b && this.area && ["x", "y", "width", "height"].every((k) => Math.abs(this.area[k] - b[k]) < 1)) return;
    if (!b && !this.area) return;
    this.area = b ? { x: b.x, y: b.y, width: b.width, height: b.height } : null;
    noteChatArea(this.areaKey(), { area: this.area });
  }

  // A pasted text file in the viewer (mods/collie-chat-image), over this chat pane.
  openText(f) {
    const a = this.paneArea();
    const at = a ? { x: a.x, y: a.y } : "pointer";
    const width = Math.round(this.width), height = Math.round(this.height ?? 700);
    openOverlay({ mod: "collie-chat-image", kind: "popup", frame: "none", width, height, at, props: { textPath: f.path, title: f.name, width, height } });
  }

  // The viewer (mods/collie-chat-image) on these images, from the i-th.
  openImages(paths, i) {
    const all = paths.map((p) => this.views[p] ? { ...this.views[p], name: p.split("/").pop(), path: p } : null);
    const images = all.filter(Boolean);
    if (!images.length) return;
    i = images.indexOf(all[i] ?? images[0]);
    // Over this chat pane, at its size (a popup's root needs its size spelled out).
    const a = this.paneArea();
    const at = a ? { x: a.x, y: a.y } : "pointer";
    const width = Math.round(this.width), height = Math.round(this.height ?? 700);
    openOverlay({ mod: "collie-chat-image", kind: "popup", frame: "none", width, height, at,
      props: { images, index: Math.max(0, Math.min(images.length - 1, i)), width, height } });
  }

  // The box's height. A hidden copy of the words at the box's width (composer()) says how many
  // rows they take; the textarea gets one row more than that, the spare one tucked under the
  // toolbar, so its words never overflow it: no scrollbar and no nudge while they fit (16
  // rows). Past 16 it shows 16 and scrolls, with its bar. A taller box shortens the list above
  // it, so the list goes back to its end the same frame when it was following the newest.
  sizeBox() {
    const rows = this.lineH && this.textH ? Math.max(1, Math.round(this.textH / this.lineH)) : 1;
    const want = Math.min(rows, 16);
    const spare = Boolean(this.lineH) && rows <= 16;
    const key = `${want}|${spare}`;
    if (key === this.boxKey) return;
    this.boxKey = key;
    this.boxRows = want;
    this.boxSpare = spare;
    this.box.set_rows(spare ? want + 1 : want);
    if (this.pinned) this.stick = true;
  }

  // The desktop's own file picker (pick-files, xdg-desktop-portal): the chosen files join
  // the message as tiles, as a drop or a paste makes them.
  pickFiles(cx) {
    cx.spawn(async (cx) => {
      const r = await exec(process.execPath, [`${appHome()}/mods/collie-chat/pick-files`]).catch(() => null);
      const list = (r?.stdout ?? "").split("\n").filter(Boolean);
      if (r && r.code !== 0) this.error = "Couldn't open the file picker.";
      if (!list.length) { cx.notify(); return; }
      this.addFiles(attach.paths(list));
      this.saveSoon(cx);
      this.box.focus();
      cx.notify();
    });
  }

  // The composer's round buttons: one size and shape, so Send and attach never change size
  // or move; only the icon and fill change.
  //   fill: "solid" (Send), "ghost" (attach), "off" (Send with nothing to send)
  round(id, icon, t, fill, fn) {
    const el = div().id(id).size(ROUND).flex_none().flex().items_center().justify_center().rounded(ROUND / 2)
      .when(fill === "solid", (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(fill === "off", (el) => el.bg(t.raised).text_color(t.dim))
      .when(fill === "ghost", (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .child(svg(icon).size(14));
    if (!fn) return el;
    return el.cursor_pointer().when(fill !== "ghost", (el) => el.hover((s) => s.opacity(0.85)))
      .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); cx.notify(); });
  }

  // The bottom row's left part: what the agent runs on (opens the picker).
  pickParts(t, open) {
    const c = this.current();
    // Sized to its words, never cut: a narrow chat drops "· 1M" first.
    const model = String(c?.label ?? agent.modelName(c?.model) ?? "");
    const pick = [(this.width ?? 600) < 460 ? model.replace(/\s*·?\s*1M$/, "") : model, agent.levelName(c?.effort), c?.fast ? "Fast" : null].filter(Boolean).join(" · ") || agent.NAMES[this.kind] || "Agent";
    return [
      h_flex().id("chat-agent-pick").h(ROUND).pl(8).pr(5).gap(4).flex_none().items_center().rounded(6)
        .text_size(12).font_medium().text_color(t.muted)
        .when(open, (el) => el.cursor_pointer().hover((x) => x.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (e) => { this.pickAt = e.position; })
          .on_click((_e, cx) => { cx.stop_propagation(); this.openPicker(this.pickAt, cx); }))
        .child(div().flex_none().whitespace_nowrap().child(pick))
        .child(svg("mods/collie-chrome/chevron-down.svg").size(12).flex_none()),
    ].filter(Boolean);
  }

  // The model button before the first message (loadChoice): the same menu, choosing what it starts on.
  freshPick(t, cx) {
    // A pick lands in this.choice.sel just after a render (settings.js applyReply), which then
    // redraws: a changed one is kept per slot here.
    const now = JSON.stringify(this.choice.sel);
    if (this.choice.saved !== undefined && now !== this.choice.saved && this.slot) try { localStorage.setItem(`choice:${this.slot}`, now); } catch {}
    this.choice.saved = now;
    return choices.modelButton(t, this.choice, {}, cx);
  }

  // macOS text editing chords the shared Textarea does not provide (Ctrl A/E are its own).
  // Returns true when it consumed the key.
  withMacActions(el) {
    let out = el;
    for (const [action, rec] of MAC_ACTIONS) {
      out = out.on_action(action, (_ev, cx) => {
        const mods = { shift: false, control: false, alt: false, platform: false, ...rec.mods };
        if (this.macEditKey({ key: rec.key, modifiers: mods }, cx)) { cx.stop_propagation(); cx.notify(); }
      });
    }
    return out;
  }

  macEditKey(e, cx) {
    const m = e.modifiers ?? {}, k = String(e.key ?? "").toLowerCase();
    if (!this.box || k.length !== 1 && k !== "left" && k !== "right" && k !== "up" && k !== "down" && k !== "backspace" && k !== "delete") return false;
    const ctrl = m.control && !m.alt && !m.platform;
    const opt = m.alt && !m.control && !m.platform;
    const cmd = m.platform && !m.control && !m.alt;
    if (!ctrl && !opt && !cmd) return false;
    const val = this.box.value() ?? "";
    const range = this.box.selected_range();
    const cur = Math.min(range.start, range.end), end = Math.max(range.start, range.end);
    const lineStart = (i) => i <= 0 ? 0 : val.lastIndexOf("\n", i - 1) + 1;
    const lineEnd = (i) => { const n = val.indexOf("\n", i); return n < 0 ? val.length : n; };
    const wordLeft = (i) => { let x = i; while (x > 0 && /\s/.test(val[x - 1])) x--; while (x > 0 && !/\s/.test(val[x - 1])) x--; return x; };
    const wordRight = (i) => { let x = i; while (x < val.length && /\s/.test(val[x])) x++; while (x < val.length && !/\s/.test(val[x])) x++; return x; };
    const move = (to, _col) => {
      if (!m.shift) {
        this.box.set_selected_range({ start: to, end: to });
      } else {
        const anchor = range.start === range.end ? range.start : (to < range.start ? range.end : range.start);
        this.box.set_selected_range({ start: Math.min(anchor, to), end: Math.max(anchor, to) });
      }
      cx.notify();
      return true;
    };
    const replaceRange = (from, to, insert = "") => {
      const next = val.slice(0, from) + insert + val.slice(to);
      this.box.set_value(next);
      const at = from + insert.length;
      this.box.set_selected_range({ start: at, end: at });
      this.lastValue = next;
      this.sizeBox();
      if (this.saveSoon) this.saveSoon(cx);
      cx.notify();
      return true;
    };
    const deleteRange = (from, to) => {
      if (from === to) return false;
      this.kill = val.slice(from, to);
      return replaceRange(from, to, "");
    };
    const lineAt = (i) => { const ls = lineStart(i), le = lineEnd(i); return { ls, le, col: i - ls }; };
    const lineMove = (dir) => {
      const { ls, le, col } = lineAt(cur);
      if (dir < 0) { if (ls === 0) return move(0); const pls = lineStart(ls - 1), ple = lineEnd(ls - 1); return move(Math.min(pls + col, ple)); }
      if (le >= val.length) return move(val.length);
      const nls = le + 1, nle = lineEnd(nls);
      return move(Math.min(nls + col, nle));
    };
    if (ctrl) {
      if (k === "a") return move(lineStart(cur));
      if (k === "e") return move(lineEnd(cur));
      if (k === "f") return move(cur === end ? Math.min(val.length, cur + 1) : end);
      if (k === "b") return move(cur === end ? Math.max(0, cur - 1) : cur);
      if (k === "p") return lineMove(-1);
      if (k === "n") return lineMove(1);
      if (k === "d") { if (cur !== end) return deleteRange(cur, end); return cur < val.length ? deleteRange(cur, cur + 1) : true; }
      if (k === "h") { if (cur !== end) return deleteRange(cur, end); return cur > 0 ? deleteRange(cur - 1, cur) : true; }
      if (k === "k") return cur === end ? deleteRange(cur, lineEnd(cur)) : deleteRange(cur, end);
      if (k === "w") return cur === end ? deleteRange(wordLeft(cur), cur) : deleteRange(cur, end);
      if (k === "t") {
        if (val.length < 2 || cur !== end) return false;
        const at = cur === val.length ? cur - 1 : cur;
        const swapped = val.slice(0, at - 1) + val[at] + val[at - 1] + val.slice(at + 1);
        this.box.set_value(swapped); this.box.set_selected_range({ start: at + 1, end: at + 1 }); this.lastValue = swapped; this.sizeBox(); if (this.saveSoon) this.saveSoon(cx); cx.notify(); return true;
      }
      if (k === "y") { if (!this.kill) return true; return replaceRange(cur, end, this.kill); }
      return false;
    }
    if (opt) {
      if (k === "left") return move(cur === end ? wordLeft(cur) : cur);
      if (k === "right") return move(cur === end ? wordRight(cur) : end);
      if (k === "up" || k === "down") return lineMove(k === "up" ? -1 : 1);
      if (k === "backspace") return cur === end ? deleteRange(wordLeft(cur), cur) : deleteRange(cur, end);
      if (k === "delete") return cur === end ? deleteRange(cur, wordRight(cur)) : deleteRange(cur, end);
      return false;
    }
    if (k === "left") return move(cur === end ? lineStart(cur) : cur);
    if (k === "right") return move(cur === end ? lineEnd(cur) : end);
    if (k === "up") return move(0);
    if (k === "down") return move(val.length);
    if (k === "backspace") return cur === end ? deleteRange(lineStart(cur), cur) : deleteRange(cur, end);
    if (k === "delete") return cur === end ? deleteRange(cur, lineEnd(cur)) : deleteRange(cur, end);
    return false;
  }

  composer(t, st, cx = null) {
    // A thread whose worker ended: read-only now.
    if (this.thread && this.ended) return div().flex_none().w_full().max_w(COLUMN + 28).mx_auto().px(14).pt(8)
      .child(h_flex().w_full().h(36).px(12).gap(8).items_center().rounded(10).border_1().border_color(t.border)
        .text_size(12.5).text_color(t.dim).child(div().size(6).flex_none().rounded(3).bg(t.dim)).child(div().flex_1().child(WORDS.ended))
        .when(Boolean(this.taskKey), (el) => el.child(this.button("chat-resume", this.resuming ? WORDS.resuming : "Resume",null, "primary", t, (cx) => this.resumeTask(cx)))));
    // An open card, or the agent's own dialog in its terminal, doesn't lock the box: words
    // written there answer it ("Reply instead…").
    const ready = this.phase === "ready" || this.phase === "fresh";
    const empty = !this.box.value().trim() && !this.files.length;
    const can = ready && !empty;
    const list = this.focused || this.paneFocused ? this.suggestions() : [];
    const recallable = !list.length && (!this.box.value() || this.recall >= 0);
    const take = (fn) => (_e, cx) => { fn(cx); cx.stop_propagation(); cx.notify(); };
    const sel = Math.min(this.slashSel, Math.max(0, list.length - 1));
    return div().flex_none().w_full().max_w(COLUMN + 28).mx_auto().px(14).pt(8).child(this.withMacActions(v_flex().id("chat-composer").w_full().rounded(10).border_1()
      // Esc stops a working agent while the box is empty and nothing is open over it.
      .key_context([list.length ? "chat_slash" : recallable ? "chat_recall" : "chat_composer",
        st === "working" && !list.length && !this.box.value().trim() && !this.quote ? "chat_stop" : null].filter(Boolean).join(" "))
      .on_action("chat_stop", take((cx) => this.stop(cx)))
      .on_action("chat_slash_up", take(() => { this.slashSel = (sel + list.length - 1) % list.length; }))
      .on_action("chat_slash_down", take(() => { this.slashSel = (sel + 1) % list.length; }))
      .on_action("chat_slash_take", take((cx) => this.pick(list[sel], cx)))
      .on_action("chat_slash_close", take(() => { this.slashOff = this.box.value().replace(/\n+$/, ""); }))
      .on_action("chat_recall_up", take(() => this.recallStep(1)))
      .on_action("chat_recall_down", take(() => this.recallStep(-1)))
      .on_key_down((e, cx) => {
        const k = e.key, m = e.modifiers ?? {};
        // The "/" list: Up and Down choose, Tab or Enter takes one, Escape closes it.
        if (list.length) {
          const sel = Math.min(this.slashSel, list.length - 1);
          if (k === "down" || k === "up") { this.slashSel = (sel + (k === "down" ? 1 : list.length - 1)) % list.length; cx.stop_propagation(); cx.notify(); return; }
          if (k === "tab") { cx.stop_propagation(); this.pick(list[sel], cx); return; }
          if (k === "escape") { this.slashOff = this.box.value().replace(/\n+$/, ""); cx.stop_propagation(); cx.notify(); return; }
        }
        // Up in an empty box: earlier messages; Down: back again.
        if ((k === "up" && (!this.box.value() || this.recall >= 0)) || (k === "down" && this.recall >= 0)) {
          if (this.recallStep(k === "up" ? 1 : -1)) { cx.stop_propagation(); cx.notify(); }
          return;
        }
        if (k === "escape" && this.quote) { this.quote = null; cx.stop_propagation(); cx.notify(); return; }
        // Enter sends, before the textarea makes it a new line; Shift+Enter stays a new line.
        if (k !== "enter" || m.shift) return;
        cx.stop_propagation();
        this.enter(cx, Boolean(m.control || m.platform));
      })
      .on_drop((e, cx) => { this.addFiles(attach.paths(e.paths ?? [])); this.saveSoon(cx); this.box.focus(); cx.notify(); })
      // Where the box is in the window, for a typed /model's picker (modelCommand()).
      .on_mouse_move((e) => { if (e.bounds) this.composerAt = e.bounds; })
      .border_color(this.focused ? t.accent : t.input).bg(t.background)
      .child(this.slashList(t, list) ?? div())
      .child(this.tiles(t) ?? div())
      // The padding is around the textarea, not on it: its own height is then exactly its rows
      // (auto-grow, 1 to 16), so it never overflows itself by the padding, which showed a
      // scrollbar in an empty box and made it scroll a few pixels on each new line.
      .child(div().relative().w_full().min_h(TEXT_ROW).px(12).pt(9).pb(4)
        // Measured, unseen: a line's height, and the words' height at the box's width (sizeBox()).
        .child(div().id("chat-line-h").absolute().top(0).left(0).opacity(0).text_size(13).child("Xg")
          .on_size_change((size, cx) => { if (Math.abs((this.lineH ?? 0) - size.height) > 0.1) { this.lineH = size.height; this.sizeBox(); cx.notify(); } }))
        .child(div().absolute().top(0).left(12).right(12).h(0).overflow_hidden().opacity(0)
          .child(div().id("chat-text-h").w_full().text_size(13)
            .child(/\n$/.test(this.box.value()) || !this.box.value() ? `${this.box.value()} ` : this.box.value())
            .on_size_change((size, cx) => { if (Math.abs((this.textH ?? 0) - size.height) > 0.1) { this.textH = size.height; this.sizeBox(); cx.notify(); } })))
        .child(Textarea.new(this.box).w_full().text_size(13).text_color(t.foreground)
          .when(Boolean(this.boxSpare && this.lineH), (el) => el.mb(-this.lineH)))
        .when(!this.box.value().trim(), (el) => el.child(div().absolute().top(9).left(12).text_size(13).text_color(t.dim)
          .child(this.asks.length || st === "blocked" ? WORDS.replyInstead : this.placeholder()))))
      // One row, on the right: what the agent runs on (opens the picker) and Send. Send never
      // turns into Stop: while the agent works it still sends (or queues); Stop is on the
      // working line above.
      .child(h_flex().h(36).pl(6).pr(6).gap(4).items_center()
        // Attach on the left, as ChatGPT and Claude have it: the desktop's file picker.
        .child(this.round("chat-attach", "mods/collie-chat/plus.svg", t, "ghost", (cx) => this.pickFiles(cx)))
        .child(div().flex_1().min_w(0))
        .when(Boolean(this.addr), (el) => el.children(this.pickParts(t, true)))
        .when(!this.addr && this.phase === "fresh" && Boolean(this.choice?.sel) && Boolean(cx), (el) => el.child(this.freshPick(t, cx)))
        // Always Send (SHEP-108): quiet with nothing to send, filled once there is.
        .child(this.round("chat-send", "mods/collie-chat/send.svg", t, can ? "solid" : "off", can ? (cx) => this.send(cx) : null)))));
  }

  // ---- alerts ---------------------------------------------------------------------------------

  // While its terminal is parked behind this chat, Herdr doesn't see the agent: no sound, no
  // toast. So this does what Herdr does: a sound when it needs the person, or finished while
  // they weren't looking, and a toast unless they're looking; and looking marks done as seen.
  alerts(cx) {
    const k = terminals().find((x) => x.address === this.addr);
    // An Assistant's chat on screen is read (unread.js): its space's row in the sidebar goes back to normal.
    if (!this.thread && unread(k) && onScreen(k)) markRead(k);
    const st = k?.status ?? null;
    const mine = this.myPane();
    const parked = Boolean(k) && !panes().some((p) => p.terminal === this.addr);
    const looking = Boolean(mine) && focused()?.pane === mine && window()?.active;
    if (parked && looking && st === "done") {
      const seen = shared("collie-chat.seen") ?? {};
      if (seen[this.addr] !== k.turn) setShared("collie-chat.seen", { ...seen, [this.addr]: k.turn });
    }
    const before = this.lastStatus;
    this.lastStatus = st;
    if (!parked || before === undefined || before === st || !mine) return;
    if (st !== "blocked" && !(st === "done" && !looking)) return;
    // An Assistant follows its space's Notify (notify.js): a new reply only on All, nothing on Off.
    if (assistant(k) && !notifies(k, st === "done" ? "message" : "need")) return;
    if (settings()?.sounds?.enabled !== false) playSound(st);
    if (looking) return;
    const tab = panes().find((p) => p.pane === mine)?.tab;
    toast({
      title: `${toastWho(k)} · ${st === "blocked" ? "Needs you" : "Finished"}`,
      body: (st === "blocked" ? this.asking() : null) ?? k.title ?? "",
      level: st === "blocked" ? "alert" : "success",
      action: tab ? { name: "tab.select", args: { id: tab } } : undefined,
    });
  }

  // This chat's own pane: the agent's core label herdr.chat (set by the pane-chat switch).
  myPane() {
    if (!this.addr && this.role) return this.slotPane();
    // A thread's pane is the one its opener recorded for this agent.
    if (this.thread) return threadOf(this.addr);
    const c = terminals().find((x) => x.address === this.addr)?.labels?.[LABELS.chat] ?? null;
    if (c && panes().some((p) => p.pane === c && p.mod === "collie-chat")) this.lastPane = c;
    return c || (this.swapping ? this.lastPane : null);
  }

  // One copy of Herdr's live lists for the whole render (live.js): a render past Herdr's 50 ms
  // is stopped, and the chat then shows "This view could not be re-rendered".
  render(cx) {
    return inRender(() => this.draw(cx));
  }

  draw(cx) {
    // The pane getting focus (opened, clicked, gone to) puts the keyboard in the message box.
    const mine = this.myPane();
    const paneFocused = Boolean(mine && focused()?.pane === mine);
    // Herdr settles pane focus a moment later, so ask again after it (as the help mod does).
    // The box also comes back after a notice (opening, restarting): it gets the keyboard then too.
    const showsBox = Boolean(this.addr) && this.phase === "ready";
    // Focus moves only outside render: from a timer callback right after it. Re-check the
    // keyboard holder when the timer fires: Inbox may have taken the keyboard in between.
    const focusBox = () => { if (!keysElsewhere(shared(KEY_HOLDER), this.areaKey())) this.box.focus(); };
    if (paneFocused && showsBox && (!this.wasFocused || !this.hadBox)) { cx.timer.after(0, focusBox); cx.timer.after(600, focusBox); }
    // The pane focused again (a command, a click on its header) can leave the box without the
    // keyboard: give it back, unless the person just pressed something inside the chat.
    // Not while the keyboard is somewhere else in the window that isn't a pane (#633): a thread's chat or the
    // Inbox's list and its search (shared "keyboard.holder", keyHolder()); Herdr still counts this pane as focused then.
    else if (paneFocused && showsBox && this.focused === false && Date.now() - (this.press?.at ?? 0) > 1500
      && !keysElsewhere(shared(KEY_HOLDER), this.areaKey())
      && Date.now() - (this.refocusAt ?? 0) > 1000) {
      this.refocusAt = Date.now();
      cx.timer.after(0, focusBox);
    }
    this.wasFocused = paneFocused;
    this.hadBox = showsBox;
    this.paneFocused = paneFocused;
    // The model picker's Restart (mods/collie-chat-models): shared "collie-chat.restartreq" = { pane, at, pick }.
    const rr = shared("collie-chat.restartreq"), pk = this.pickKey();
    if (rr && pk && rr.pane === pk && rr.at !== this.restartReqAt && Date.now() - rr.at < 5000) {
      this.restartReqAt = rr.at;
      cx.timer.after(0, (cx) => { this.applyPick(rr.pick, cx); cx.notify(); });
    }
    // The header's Terminal on a chat with no agent yet (pane-chat): start it, then show its
    // terminal. Shared "collie-chat.startreq" = { pane, at }.
    const stq = shared("collie-chat.startreq");
    if (stq && stq.pane === mine && stq.at !== this.startReqAt && Date.now() - stq.at < 5000 && this.phase === "fresh") {
      this.startReqAt = stq.at;
      cx.timer.after(0, (cx) => { this.startAgent(null, cx, true); });
    }
    // Inbox Reply fills the composer and binds the next message to its Work refs.
    const rawRequest = shared("collie-chat.request");
    const request = chatRequest(rawRequest, mine, this.lastRequestAt);
    if (request?.action?.kind === "prefill") {
      this.lastRequestAt = request.at;
      this.workReply = rawRequest.reply ?? null;
      const text = request.action.text;
      cx.timer.after(0, () => {
        const had = this.box.value().trim();
        fillBox(this.box, had && !had.startsWith(text) ? `${text}\n\n${had}` : had || text);
      });
    }
    // The emoji row's pick (mods/collie-chat-react): shared "collie-chat.reactreq" = { pane, at, target, text, emoji }.
    // A thread asked for: shared "collie-chat.threadreq" = { terminal,
    // task, title, space, at }; the assistant chat in that space opens it.
    const tq = shared("collie-chat.threadreq");
    if (tq && tq.at !== this.threadReqAt && Date.now() - tq.at < 5000 && this.role === "assistant" && mine) {
      const tab = panes().find((p) => p.pane === mine)?.tab;
      const space = spaces().find((x) => x.tabs.some((t) => t.id === tab))?.id;
      // A worker runs as its assistant's hc child, with no space of its own: its parent's chat
      // takes it; one whose parent shows no chat goes to the assistant of the space asked.
      const parent = terminals().find((k) => k.address === tq.terminal)?.parent ?? null;
      const pc = parent && terminals().find((k) => k.address === parent)?.labels?.[LABELS.chat];
      const parentChat = Boolean(pc) && panes().some((p) => p.pane === pc && p.mod === "collie-chat");
      if (parent === this.addr || (!parentChat && (!tq.space || tq.space === space))) {
        this.threadReqAt = tq.at;
        setShared("collie-chat.threadack", tq.at);
        cx.timer.after(0, () => openInbox());
      }
    }
    const rq = shared("collie-chat.reactreq");
    if (rq && rq.pane === mine && rq.at !== this.reactReqAt && Date.now() - rq.at < 5000) {
      this.reactReqAt = rq.at;
      cx.timer.after(0, (cx) => { this.toggleReaction(rq.target, rq.text, rq.emoji, cx); });
    }
    this.alerts(cx);
    const t = theme();
    const st = this.status() ?? null;
    if (st === "working" && this.lastWorking !== "working") this.workingSince = Date.now();
    if (st !== "working") this.stopping = false;
    this.lastWorking = st;
    const root = v_flex().id("chat").size_full().bg(t.background).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => {
        if (e.keystroke !== "cmd-c" && !(e.modifiers?.platform && e.key?.toLowerCase() === "c")) return;
        if (this.copySettledSelection(cx)) cx.stop_propagation();
      })
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.width) > 1) this.width = size.width;
        this.height = size.height;
        if (this.pinned) this.stick = true;
        this.noteArea(null);
        cx.notify();
      })
      .on_mouse_move((e, cx) => {
        if (e.bounds) this.noteArea(e.bounds);
        // A text drag is not a click on the row it started in.
        if (this.press && e.pressed_button === "left" && this.pressWin) {
          const dx = e.position.x - this.pressWin.x, dy = e.position.y - this.pressWin.y;
          if (dx * dx + dy * dy > 64) this.press.dragged = true;
        }
        // A scrollbar drag moves the transcript without a wheel event; redraw its window.
        const off = this.scroll.offset?.().y;
        if (off != null && Math.abs(off - (this.scrollSeen ?? 0)) > 0.5) { this.scrollSeen = off; cx.notify(); }
      })
      // Where a press was, for the action buttons, row hit tests and drag vs click.
      .on_mouse_down("left", (e, cx) => {
        const wasArmed = this.selectArmed;
        this.selectArmed = false;
        setSelectArmed(false);
        const press = { x: e.local_position?.x, y: e.local_position?.y, at: Date.now(), dragged: false, released: false };
        this.press = press;
        this.selection = null;
        this.lastSelection = null;
        this.rightHandled = false;
        holdKeys(this.areaKey());
        this.pressWin = e.position;
        this.keepIcons = null;
        if (e.bounds) this.noteArea(e.bounds);
        cx.timer.after(400, (cx) => {
          if (this.press !== press || press.released || press.dragged) return;
          this.selectArmed = true;
          setSelectArmed(true);
          cx.notify();
        });
        if (wasArmed) cx.notify();
      })
      .on_mouse_up("left", () => { if (this.press) this.press.released = true; })
      // Files dropped anywhere on the chat go with the next message.
      .on_drop((e, cx) => { this.addFiles(attach.paths(e.paths ?? [])); this.saveSoon(cx); this.box.focus(); cx.notify(); });

    // Starting (or the new agent's log not there yet): the person's message shows at once.
    const starting = (this.phase === "starting" || (this.phase === "finding" && this.role && !this.path)) && this.pending.length > 0;
    if (this.phase === "fresh") {
      return root.child(this.fresh(t)).child(this.composer(t, null, cx)).child(div().flex_none().h(12));
    }
    if (!this.addr && !starting) return root.child(this.notice(t, WORDS.noAgent, WORDS.noAgentBody, [
      this.button("chat-close", "Close", null, "secondary", t, () => this.closeSelf())]));
    // A thread whose worker ended before its conversation was read: the same quiet words.
    if (this.phase === "ended" && this.thread) return root.child(this.notice(t, WORDS.taskEnded, null, [
      ...(this.taskKey ? [this.button("chat-resume", this.resuming ? WORDS.resuming : "Resume",null, "primary", t, (cx) => this.resumeTask(cx))] : []),
      this.button("chat-close", "Close", null, "secondary", t, () => this.closeSelf())]));
    if (this.phase === "ended" && !this.swapping) return root.child(this.notice(t, WORDS.agentEnded, null, [
      this.button("chat-close", "Close chat", null, "secondary", t, () => this.closeSelf())]));
    const open = this.button("chat-open-terminal", WORDS.openTerminal,"mods/collie-chrome/terminal.svg", "primary", t, () => this.toTerminal());
    if (this.phase === "unsupported") return root.child(this.notice(t, WORDS.unsupported, WORDS.unsupportedBody, [open]));
    if (this.phase === "none") return root.child(this.notice(t, WORDS.notFound, WORDS.notFoundBody, [open]));
    if ((this.phase === "finding" && !starting) || this.phase === "ended") return root.child(this.notice(t, this.swapping ? WORDS.restarting : WORDS.opening, null));

    this.sizeBox();
    // An Assistant's chat: its tasks' workers' asks, before the rows (their live rows say so).
    this.wasks = this.workerAsks(cx);
    // Secrets asked for: this agent's, and its workers' (shown with their asks).
    this.sasks = this.addr ? this.secretCards.items(this.addr) : [];
    this.secretCards.prepare([...this.sasks, ...this.wasks.filter((a) => a.secret).map((a) => a.secret)], cx);
    if (this.focusSecret) {
      const ask = this.sasks.find((a) => !a.kept) ?? this.wasks.find((a) => a.secret)?.secret;
      if (Date.now() - this.focusSecret > 5000) this.focusSecret = null;
      else if (ask && this.secretCards.ready(ask)) { this.focusSecret = null; cx.timer.after(0, () => this.secretCards.focus(ask)); }
    }
    const rows = this.rows();
    // First-seen times this render found (seenAt()), shared once it's done; the newest 60 kept.
    if (this.seenNew && !this.seenFlush) {
      this.seenFlush = true;
      cx.timer.after(0, () => {
        const all = { ...(shared("collie-chat.cardseen") ?? {}), ...this.seenNew };
        this.seenNew = null; this.seenFlush = false;
        setShared("collie-chat.cardseen", Object.fromEntries(Object.entries(all).sort((a, b) => b[1] - a[1]).slice(0, 60)));
      });
    }
    // Find: the current match's row comes into view once per step.
    const found = this.finding ? this.findMatches(rows) : [];
    const current = found.length ? this.findRow(found) : null;
    if (this.findJump && current) {
      this.findJump = false;
      this.pinned = false;
      if (rows[current.index]) this.scrollTarget = { id: rows[current.index].id, center: true, fresh: true };
    }
    const lit = new Set(found.map((m) => m.id));
    this.needViews([...this.files.filter((f) => f.image).map((f) => f.path), ...rows.flatMap((r) => (r.kind === "imgs" ? r.paths : []))], cx);
    // What sits under the list (an ask card, the working line) changes its height: stay on the newest.
    const below = `${this.asks.length}|${this.sasks.map((a) => a.name + (a.kept ? "+" : "")).join(",")}|${this.wasks.map((a) => a.id).join(",")}|${[this.addr, ...this.workerTasks().keys()].map((a) => openCard(a)?.id ?? "").join("")}|${st}|${this.focused}|${this.queue.length}|${this.files.length}|${Boolean(this.quote)}`;
    if (below !== this.below) { this.below = below; if (this.pinned) this.stick = true; }
    const widthBucket = Math.floor(this.width / 8);
    if (this.heightsFor !== widthBucket) {
      this.resetHeights(widthBucket / (this.heightsFor || widthBucket));
      this.heightsFor = widthBucket;
    }
    const keys = this.rowsCache?.rows === rows ? this.rowsCache.keys : rows.map((x) => this.key(x));
    if (this.currentRows !== rows || this.sizes.length !== rows.length) this.prepareSizes(rows, keys);
    const sizes = this.sizes;
    this.follow_bottom(rows);
    const viewH = Math.max(1, this.scroll?.viewport_size?.().height || ((this.listH ?? 800) - 8));
    const win = rows.length
      ? this.transcriptWindow(rows, viewH)
      : { start: 0, end: 0, renderStart: 0, renderEnd: 0, top: 0, height: 0, exact: false };
    if (rows.length && (!(win.renderEnd > win.renderStart) || win.height <= 0)) this.blank = true;
    // A reveal is exact: a viewport-tall block at the target offset, so revealing it scrolls
    // there with only the movement needed (plain ScrollHandle has no absolute scroll).
    if (win.exact) this.scroll.scroll_to_item(1);
    const body = rows.length === 0
      ? this.notice(t, "No messages", "Write to the agent below.")
      : v_flex().relative().flex_1().min_h(0).pt(8)
        .id("chat-body")
        .on_size_change((size, cx) => {
          const was = this.listH;
          this.listH = size.height;
          if (was && Math.abs(was - size.height) > 0.5 && this.pinned) { this.stick = true; cx.notify(); }
        })
        // How far down the list a press was, for the action bands (rows take no handlers).
        .on_mouse_down("left", (e) => { this.bodyPress = e.local_position?.y; })
        // Rows' hover styles show on a redraw: one per 6 px the pointer moves down or up.
        .on_mouse_move((e, cx) => {
          const b = Math.floor((e.local_position?.y ?? 0) / 6);
          if (b !== this.hoverBand) { this.hoverBand = b; cx.notify(); }
        })
        .on_hover((hovered, cx) => { if (!hovered) { this.hoverBand = null; cx.notify(); } })
        .on_scroll_wheel((e, cx) => {
          const y = e.delta?.y ?? 0;
          // Where the list is scrolled to: wheel moves it before the next layout says so.
          const kh = Math.max(1, this.scroll?.viewport_size?.().height || ((this.listH ?? 800) - 8));
          const max = Math.max(0, this.totalHeight - kh);
          this.wheelAt = Date.now();
          this.scrollTarget = null;
          this.scrollTop = Math.min(max, Math.max(0, (this.scrollTop ?? 0) - y));
          // Scrolling up to read stops following the newest; back at the bottom follows again.
          if (y > 0 && this.pinned) { this.pinned = false; cx.notify(); }
          if (y < 0 && !this.pinned && this.range && this.range.end >= rows.length) { this.pinned = true; cx.notify(); }
          if (y > 0 && (this.range?.start ?? 9) <= 1) this.loadEarlier(cx);
          cx.notify();
        })
        .child(v_flex().id("chat-rows").w_full().flex_1().min_h(0).overflow_y_scroll().track_scroll(this.scroll)
          .child(div().w_full().flex_none().h(win.top))
          .child(div().relative().w_full().flex_none().h(win.height).overflow_hidden()
            .children(rows.slice(win.renderStart, win.renderEnd).map((x, j) => {
              const index = win.renderStart + j;
              const flash = this.flash && (x.id === this.flash.id || String(x.id).startsWith(`${this.flash.id}:`));
              return div().id(`chat-row-${x.id}`).absolute().left(0).right(0).top(this.offsetAt(index) - win.top).h(sizes[index])
                .when(!x.bar || x.kind === "band", (el) => el.overflow_hidden())
                // Find: rows with matches tinted, the current one more.
                .when(lit.has(x.id), (el) => el.child(div().absolute().inset_0().rounded(10).bg(t.accent + (current?.id === x.id ? "38" : "14"))))
                // Ids carry the width's generation, as the measurer's do: a reply's words keep the
                // width they were first laid out at, so after a resize (a restart's first narrow
                // frames) they'd stay narrow and tall, spilling under the next row.
                .child(this.row(x, t, `v${this.measureGen}-`, x.bar ? (what, cx) => this.act(x.bar, what, cx) : null))
                .when(Boolean(flash), (el) => el.child(div().id(`flash-${x.id}`).absolute().inset_0().rounded(10).bg(t.accent + "26")
                  .opacity(this.flash.on ? 1 : 0).transition("opacity", { duration: 1100, easing: "ease-out" })))
                .on_click((_e, cx) => { this.clickRow(x.id, rows, cx, sizes); cx.notify(); })
            })))
          .child(div().w_full().flex_none().h(Math.max(0, this.totalHeight - win.top - win.height))))
        .child(Scrollbar.vertical("chat-rows").absolute().inset_0())
        .child(this.measurer(rows, keys, t))
        // Cards' controls measured (strips.js hit()), and where question cards' keys come in.
        .child(strips.measure(t, rows.filter((r) => r.kind === "cardstrip").map((r) => r.s), this.cardW, (cx) => cx.notify()))
        .child(this.cards.sink("own")).child(this.workerCards.sink("worker"))
        .when(!this.pinned, (el) => {
          // Scrolled up: a card waiting below what's shown is pointed to; else the newest.
          const below = rows.map((r, i) => (r.kind === "cardstrip" && r.first && i >= (this.range?.end ?? rows.length) ? i : -1)).filter((i) => i >= 0);
          const label = questionsBelow(below.length);
          return el.child(h_flex().absolute().bottom(10).left(0).right(0).justify_center()
            .child(h_flex().id("chat-latest").h(26).px(10).gap(5).items_center().rounded(13).cursor_pointer()
              .bg(t.popover).border_1().border_color(t.border).shadow_md().text_size(12).text_color(t.muted)
              .hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => {
                if (below.length && rows[below[0]]) this.scrollTarget = { id: rows[below[0]].id, center: true, fresh: true };
                else { this.pinned = true; this.stick = true; this.scrollTarget = { bottom: true, fresh: true }; }
                cx.notify();
              })
              .when(below.length > 0, (el) => el.child(div().size(6).flex_none().rounded(3).bg(red())))
              .child(svg("mods/collie-chrome/chevron-down.svg").size(12).flex_none()).child(label)));
        });
    return root
      .when(this.finding, (el) => el.child(this.findBar(t, rows)))
      .child(body)
      .when(Boolean(this.error), (el) => el.child(div().flex_none().px(18).py(4).text_size(12).text_color(t.blocked).truncate().child(this.error)))
      .child(this.statusLine(t, st) ?? div())
      .child(this.queued(t) ?? div())
      .child(this.background(t, st, cx) ?? div())
      .child(this.composer(t, st))
      .child(div().flex_none().h(12));
  }

  // Rows not measured yet, drawn once out of sight at the list's width; their heights go to
  // the list, which then places every row exactly. Those near what is shown go first.
  measurer(rows, keys, t) {
    const visible = Math.max(1, Math.ceil((this.listH ?? 800) / 40));
    const lo = Math.max(0, (this.range?.start ?? rows.length - 1) - visible);
    const hi = Math.min(rows.length, (this.range?.end ?? rows.length) + visible);
    const nearKeys = new Set(keys.slice(lo, hi));
    const cached = this.rowsCache?.rows === rows ? this.rowsCache : null;
    const contentAt = (i) => {
      if (cached?.contents?.[i] !== undefined) return cached.contents[i];
      const content = this.rowContent(rows[i]);
      if (cached) cached.contents[i] = content;
      return content;
    };
    if (this.queuedFor !== rows) {
      this.queuedFor = rows;
      const sigs = new Array(rows.length);
      this.measureQueue.clear();
      // Only a newly derived suffix needs its changed content queued immediately. Visible rows
      // are considered below on every range change, including a scroll back to evicted rows.
      // Comparing cheap row fingerprints avoids serializing every row on each streaming update.
      const previousKeys = this.previousKeys ?? [];
      const previousSigs = this.previousSigs ?? [];
      let common = 0;
      while (common < previousKeys.length && common < rows.length && keys[common] === previousKeys[common]) {
        const sig = this.rowSig(rows[common]);
        sigs[common] = sig;
        if (sig !== previousSigs[common]) break;
        common++;
      }
      for (let i = common; i < rows.length; i++) {
        sigs[i] = this.rowSig(rows[i]);
        const content = contentAt(i);
        if (this.measureContent.get(keys[i]) !== content) this.measureQueue.add(i);
      }
      this.previousRows = rows;
      this.previousKeys = keys;
      this.previousSigs = sigs;
    }
    for (let i = lo; i < hi; i++) {
      const content = contentAt(i);
      if (this.measureContent.get(keys[i]) !== content) this.measureQueue.add(i);
    }
    const near = this.anchor && Date.now() < this.anchor.until
      ? Math.max(0, rows.findIndex((r) => r.id === this.anchor.id))
      : this.range ? this.range.start : rows.length - 1;
    // Queue membership is restricted to the current neighborhood, so measuring an empty
    // queue never walks history and pending selection needs no sort.
    const pending = [...this.measureQueue].filter((i) => nearKeys.has(keys[i])).slice(0, 60);
    // Markdown may lay out after its first frame: visible rows report a second time, without
    // revisiting old rows elsewhere in the conversation.
    const visibleAgain = keys.slice(this.range?.start ?? 0, this.range?.end ?? 0).map((key, offset) => offset + (this.range?.start ?? 0))
      .filter((i) => this.heights.has(keys[i]) && !this.measureQueue.has(i));
    const order = [...new Set([...pending, ...visibleAgain])].slice(0, 60);
    this.measureQueue = new Set(pending);
    return div().absolute().top(0).left(0).w(this.width).h(0).overflow_hidden().opacity(0)
      .child(v_flex().w_full().children(order.map((i) => div().id(`m${this.measureGen}-${keys[i]}`).flex_none().w_full()
        .on_size_change((size, cx) => {
          const content = this.rowContent(rows[i]);
          if (this.measureContent.get(keys[i]) === content && this.heights.get(keys[i]) === size.height) return;
          this.measureQueue.delete(i);
          this.setHeight(keys[i], size.height, content, new Set(keys.slice(this.range?.start ?? 0, this.range?.end ?? 0)));
          if (this.pinned) this.stick = true;
          if (this.anchor && Date.now() < this.anchor.until) this.reanchor = true;
          this.frameNotify.schedule(cx, this);
        })
        .child(this.row(rows[i], t, "m-")))));
  }
}

/** One mod, two shells: the Inbox workbench (a layout block with props.view) and the chat itself.
 *  The chat is this class; an Inbox block is answered by the Inbox view it holds. */
class Collie extends Chat {
  init(_props, cx) {
    if (!(_props?.view ?? props()?.view)) return super.init(_props, cx);
    this.inbox = new Inbox();
    return this.inbox.init(_props, cx);
  }

  render(cx) {
    return this.inbox ? this.inbox.render(cx) : super.render(cx);
  }

  // An Inbox block holds no Chat resources (box, findBox, scroll); Chat's close would fail on them.
  async close(cx) {
    if (this.inbox) return;
    return super.close(cx);
  }
}

export default guardView(Collie, "collie-chat");
