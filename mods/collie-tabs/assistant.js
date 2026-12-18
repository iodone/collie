import { selectWorktree } from "./lib/worktree-context.js";

// Assistants: an agent started from the `assistant` template (herdr-core), at most one per
// space, in a tab of its own pinned first. Its workers are agents it started in tabs of their own:
// its children, or terminals labelled herdr.assistant=<its tab> (they survive its restart).
// A assistant tab can also have no agent yet: a chat pane (mods/collie-chat, props.role "assistant")
// that starts the assistant on the person's first message. Those are recorded in shared
// "assistant.slots" = { [slot]: { space, tab, pane, folder } }. New spaces get one, on this
// computer and on other machines alike (it runs on the space's machine), unless shared
// "assistant.auto" is false.
// This mod owns Assistant lifecycle; it is not a generated shared copy.

import { appHome, exec, hc, run, openOverlay, shared, setShared, home, machines, focused, readTextFile } from "herdr";
import { isWorktreePath } from "./core/paths.js";
import { terminals, panes, spaces as allSpaces } from "./live.js";
import { chatPane, chatLabel } from "./core/spaces.js";
import { logSpace } from "./spacelog.js";
import { toast, plainError } from "./lib/ui.js";
import { LABELS } from "./core/labels.js";

// "vm/tb12" -> ["vm", "tb12"]; this machine's ids have no prefix.
const split = (id) => (id?.includes("/") ? [id.split("/")[0], id.split("/").slice(1).join("/")] : ["", id]);

// Collie Assistants are identified by their explicit role; legacy Shepherdr assistant
// templates are not adopted into a Collie space.
export const isAssistant = (k) => k?.state === "live" && k.labels?.[LABELS.role] === "assistant";

// The live assistant terminal in a tab, or null. `ps`: panes(), passed in by a caller that
// asks for many tabs (each panes() call copies every pane).
export function assistantIn(tabId, all = terminals(), ps = null) {
  const [machine, tab] = split(tabId);
  const direct = all.find((k) => isAssistant(k) && k.labels?.[LABELS.tab] === tab && split(k.address)[0] === machine);
  if (direct) return direct;
  // In Chat mode the agent has no pane and no tab label: its chat pane (herdr.chat) says where it is.
  const chats = new Set((ps ?? panes()).filter((p) => p.mod === "collie-chat" && p.tab === tabId).map((p) => p.pane));
  return chats.size ? all.find((k) => isAssistant(k) && chats.has(chatPane(k))) ?? null : null;
}

// The agentless assistant chat in a tab ({ slot, space, tab, pane, folder }), or null.
export function slotIn(tabId, slots = shared("assistant.slots") ?? {}, ps = null) {
  for (const [slot, s] of Object.entries(slots))
    if (s.tab === tabId && (ps ??= panes()).some((p) => p.pane === s.pane && p.tab === tabId)) return { slot, ...s };
  return null;
}

// A assistant's tab: one with a assistant agent, or a assistant chat waiting for its first message.
export const isAssistantTab = (tabId, all = terminals(), ps = null) => {
  ps ??= panes();
  return Boolean(assistantIn(tabId, all, ps) || slotIn(tabId, undefined, ps));
};

// A space's assistant tab, or null. One terminals() and panes() for all its tabs.
export function assistantTab(space, all = terminals(), ps = null) {
  if (!space) return null;
  ps ??= panes();
  const slots = shared("assistant.slots") ?? {};
  return space.tabs.find((t) => assistantIn(t.id, all, ps) || slotIn(t.id, slots, ps)) ?? null;
}

// Whether new spaces get a assistant tab: on unless shared "assistant.auto" is false (no UI;
// set it by hand to turn it off).
export const autoAssistant = () => shared("assistant.auto") !== false;

// Whose worker a terminal is: its assistant's address, or its parent's.
export function parentOf(k, all = terminals()) {
  const tab = k.labels?.[LABELS.assistant];
  if (tab) {
    const [machine] = split(k.address);
    const c = assistantIn(machine ? `${machine}/${tab}` : tab, all);
    if (c && c.address !== k.address) return c.address;
  }
  return k.parent ?? null;
}

// A assistant's live workers.
export const workersOf = (coord, all = terminals()) =>
  coord ? all.filter((k) => k.state === "live" && k.address !== coord.address && parentOf(k, all) === coord.address) : [];

// The agent a tab shows: its assistant, else its first agent terminal.
export function agentIn(tabId, all = terminals()) {
  const c = assistantIn(tabId, all);
  if (c) return c;
  const p = panes().find((p) => p.tab === tabId && p.terminal && p.program?.agent);
  return p ? all.find((k) => k.address === p.terminal && k.state === "live") ?? null : null;
}

// The menu entry (knownAgents()) a terminal runs, or null.
export function entryFor(k, known) {
  if (!k) return null;
  const base = (s) => (s ?? "").split(/[\\/]/).pop();
  const chosen = k.labels?.[LABELS.agent];
  if (chosen) return known.find((a) => base(a.run?.[0]) === chosen) ?? null;
  return known.find((a) => a.key === k.program?.key) ?? known.find((a) => base(a.run?.[0]) === base(k.foreground?.argv?.[0] ?? k.argv?.[0])) ?? null;
}

// The helper scripts run detached: the menu that starts one closes at once. macOS has no setsid (#736): there the
// script runs in a job of its own (set -m) under nohup, so it outlives the menu all the same.
export const DETACH = 'if command -v setsid >/dev/null 2>&1; then setsid -f bash "$0" "$@"; else set -m; nohup bash "$0" "$@" & fi >/dev/null 2>&1 </dev/null';
function script(name, args) {
  return exec("bash", ["-c", DETACH, `${appHome()}/mods/collie-tabs/bin/${name}.sh`, ...args]);
}

/** Is `path` the folder `root`, or inside it? */
const within = (path, root) => typeof path === "string" && typeof root === "string" && root !== "" && (path === root || path.startsWith(`${root}/`));

// Where a space's assistant works: the space's own folder. A pane's folder stands in for it only
// when that folder is inside this space's folder and in no other space's: a space's folder can hold
// another space's, a pane can sit in that one, and an Assistant must never start in another space's
// repository.
function folderOf(space) {
  const mine = new Set(space.tabs.map((t) => t.id));
  const p = panes().find((p) => mine.has(p.tab) && p.focused && p.cwd) ?? panes().find((p) => mine.has(p.tab) && p.cwd);
  // A pane in Chat mode isn't a terminal pane: its agent's folder stands in for it.
  const chat = !p && panes().find((q) => mine.has(q.tab) && q.mod === "collie-chat");
  const agent = chat && terminals().find((k) => chatPane(k) === chat.pane);
  const seen = p?.cwd ?? agent?.cwd ?? null;
  const own = space.folder || home();
  if (!seen || !within(seen, own)) return own;
  return allSpaces().some((s) => s.id !== space.id && within(seen, s.folder)) ? own : seen;
}

export const LOCAL_MACHINE = "local";
// A scope's machine (null: this computer).
export const machineOfSpace = (id) => (String(id).includes("/") ? String(id).split("/")[0] : LOCAL_MACHINE);

// One app command, waited for, with what it made ({ tab, pane, ... }).
async function app(name, args) {
  const r = await exec("herdr-app", ["do", name, ...Object.entries(args).flatMap(([k, v]) => [`--${k}`, typeof v === "string" ? v : JSON.stringify(v)])]);
  let out = {};
  try { out = JSON.parse(r.stdout || "{}"); } catch {}
  if (r.code !== 0 || out.error) throw new Error(out.error || r.stderr.trim() || `${name} failed`);
  return out;
}

// Whether a machine (null: this computer) has its layout here now: Herdr adds tabs only then.
const machineReady = (name) => machines().find((m) => (m.name ?? null) === (name ?? null))?.layout === "ready";

// A space's Assistant already running on its machine with no chat of its own here (started from
// the web app, or its tab closed while it ran on): the new tab takes it instead of starting another.
function runningAssistant(space, ps = panes()) {
  const id = String(space.id).split("/").pop(), machine = space.machine ?? "";
  const shown = (k) => ps.some((p) => p.terminal === k.address || (p.mod === "collie-chat" && p.pane === chatPane(k)));
  return terminals().find((k) => isAssistant(k) && split(k.address)[0] === machine && !shown(k)
    && [k.labels?.[LABELS.assistantSpace], k.labels?.[LABELS.space]].includes(id)) ?? null;
}

// Opens a space's assistant tab, first in the space: a chat with no agent yet, which starts
// the assistant on the person's first message (mods/collie-chat), on the space's machine. show: go to
// it; else the view stays. settings ({ agent, model, effort, fast, perm }, from the New space
// dialog): what it starts with. A machine that's offline gets it once it's back (watchNewSpaces).
export async function openAssistant(space, show = true, settings = null) {
  if (!space || isWorktreePath(space.folder)) return;
  // One Assistant per space: a second copy would split the chat from its workers.
  const existing = assistantTab(space);
  if (existing && assistantIn(existing.id)) {
    if (!space.active) run("space.select", { id: space.id });
    if (show) run("tab.select", { id: existing.id });
    return;
  }
  if (existing) {
    // An agentless tab may carry legacy Assistant props. Rebuild it so reopening from Files +
    // uses the same Assistant template, CLI skill injection and keep-mode launch as a new space.
    await app("tab.close", { id: existing.id, confirmed: true });
    const slots = shared("assistant.slots") ?? {};
    setShared("assistant.slots", Object.fromEntries(Object.entries(slots).filter(([, value]) => value.tab !== existing.id)));
  }
  if (space.machine && !machineReady(space.machine)) {
    setShared("assistant.pending", { ...(shared("assistant.pending") ?? {}), [space.id]: { settings, at: Date.now() } });
    toast({ title: `${space.machine} is offline`, body: "Its Assistant starts when it's back." });
    return;
  }
  const folder = folderOf(space);
  // Inbox has its own assistant settings; never fall back to Shepherdr's Assistant.
  if (!settings) {
    const raw = await readTextFile(`${home()}/.config/collie/assistant.json`).catch(() => null);
    const cfg = raw ? JSON.parse(raw) : {};
    const everywhere = cfg.everywhere?.assistant ?? {};
    const local = cfg.spaces?.[space.id]?.assistant ?? {};
    const selected = { ...everywhere, ...local };
    settings = {
      agent: selected.cli ?? "claude",
      model: selected.model && selected.model !== "default" ? selected.model : null,
      effort: selected.effort ?? null,
      fast: selected.fast ?? false, perm: selected.perm ?? "auto",
    };
  }
  const slot = `coord-${space.id}-${Math.random().toString(36).slice(2, 10)}`;
  settings = settings.agent
    ? { ...settings, perm: settings.perm ?? "auto" }
    : null;
  if (!settings) {
    toast({ title: "Configure Inbox Assistant first", body: "Open Collie settings and choose Codex or Claude.", level: "error" });
    return;
  }
  const was = focused();
  const running = runningAssistant(space);
  try {
    const out = await app("tab.new", {
      space: space.id,
      name: "Assistant",
      mod: "collie-chat",
      props: { role: "assistant", template: "assistant", space: space.id, folder, slot, settings },
    });
    const pane = out.pane ?? panes().find((p) => p.tab === out.tab && p.mod === "collie-chat")?.pane ?? null;
    setShared("assistant.slots", { ...liveSlots(), [slot]: { space: space.id, tab: out.tab, pane, folder } });
    // The chat follows the agent its slot names (mods/collie-chat adoptSlot).
    if (running && pane) await hc(["keep", running.address]).catch(() => {});
    if (running && pane) await hc(["label", running.address, `herdr.chat=${chatLabel(pane)}`, `herdr.chat.slot=${slot}`, `herdr.chat.origin=slot:${slot}`,
      `herdr.assistant.tab=${String(out.tab).split("/").pop()}`]).catch(() => {});
    await app("tab.move", { id: out.tab, index: 1 });
    if (show) {
      if (!space.active) run("space.select", { id: space.id });
      run("tab.select", { id: out.tab });
    } else if (was?.pane) run("pane.focus", { pane: was.pane }); // tab.new shows the new tab: back to where the person was.
  } catch (e) {
    toast({ title: "Assistant didn't open", body: plainError(e), level: "error" });
  }
}

// New space: the New space dialog (mods/collie-space), on the space's machine (none: this computer).
// It finds that machine's recent folders and home first, so the dialog opens at the height its
// content needs, its paths shown from that home.
export async function newSpace(space) {
  // The machine asked for, else (it can't be reached) this computer: the dialog's Machine choice
  // offers the rest, shown while another machine is connected.
  const asked = space?.machine ?? null;
  const machine = asked && !machineReady(asked) ? null : asked;
  const choosing = machines().some((m) => m.name && m.layout === "ready");
  const [recent, at] = await Promise.all([recentFolders(machine).catch(() => []), homeOf(machine).catch(() => null)]);
  if (!at) return toast({ title: `Couldn't reach ${machine}`, body: "Try New space again once it's connected.", level: "error" });
  // The dialog draws its own panel (frame "none"), centered as tall as what it shows now.
  openOverlay({ mod: "collie-space", kind: "dialog", frame: "none", width: 460, height: newSpaceHeight(recent.length, choosing), props: { recent, machine, home: at } });
}

// A machine's home folder (null: this computer's).
export async function homeOf(machine = null) {
  if (!machine) return home();
  const r = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: machine });
  return r.code === 0 && r.stdout.startsWith("/") ? r.stdout : null;
}

// The New space dialog's parts, in px (mods/collie-space draws them at these sizes): its padding,
// title, the Machine label and field (gap apart, a section after), the Folder label and field (gap
// apart), the recent folder rows (at most NEWSPACE_SHOWN, then Choose folder…), the note under the
// field, and the buttons, with a section before them.
export const NEWSPACE = { pad: 18, title: 20, label: 16, gap: 4, field: 32, row: 31, buttons: 32, section: 16, note: 24 };
export const NEWSPACE_SHOWN = 5;
// choosing: the Machine choice shows (its label, field and the space under it).
export function newSpaceHeight(n, choosing = false) {
  const k = NEWSPACE, rows = Math.min(NEWSPACE_SHOWN, n) + 1;
  return (choosing ? k.label + k.gap + k.field + k.section : 0) + 2 * k.pad + k.title + k.section + k.label + k.gap + k.field + k.gap
    + rows * k.row + k.note + k.section + k.buttons;
}

// A machine's folders people worked in (null: this computer's), newest first, at most 8: its spaces'
// terminals and other agents', each as its repo's top folder. Task worktrees are left out (they
// belong to a task).
export async function recentFolders(machine = null) {
  const at = new Map();
  const add = (p, t) => { if (p && !isWorktreePath(p)) at.set(p, Math.max(at.get(p) ?? 0, t ?? 0)); };
  const there = (id) => (machine ? id.startsWith(`${machine}/`) : !id.includes("/"));
  for (const k of terminals()) if (there(k.address)) add(k.foreground?.cwd ?? k.cwd, k.created_ms);
  for (const p of panes()) if (p.cwd && there(p.pane) && there(p.tab)) add(p.cwd, Date.now());
  const paths = [...at.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p).slice(0, 40);
  const r = await exec("sh", ["-c", 'for d; do [ -d "$d" ] || continue; git -C "$d" rev-parse --show-toplevel 2>/dev/null || echo "$d"; done', "x", ...paths], machine ? { on: machine } : {});
  const out = [];
  for (const p of r.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
    if (!out.includes(p) && !isWorktreePath(p)) out.push(p);
    if (out.length >= 8) break;
  }
  return out;
}

// Makes a space at `folder` (New space dialog), on `machine` (null: this computer), and its
// Assistant tab, started with `settings` on the first message (undefined: Collie settings'
// choice, as openAssistant reads it); settings null leaves the space without one. Lands in it.
// `icon`: the emoji the dialog picked (null: "#"), kept in shared "collie.spaceIcons"
// ({ [space id]: emoji }), as the sidebar's Rename keeps a space's. Resolves with the space id.
// With a assistant, the space has only its Assistant tab: Herdr's first shell tab goes, while
// it is still a fresh shell nobody used.
export async function createSpace(folder, settings, machine = null, icon = null) {
  setShared("assistant.creating", Date.now());
  // Named from the start, as Herdr would call it (the repo's name, else the folder's) but "Home" at home:
  // an unnamed space follows its first terminal, and with the assistant parked in a chat that
  // can be a task's worker in its worktree ("task-3-..."). A name given stays.
  const name = await placeName(folder, machine);
  const out = await app("space.new", { folder, name, ...(machine ? { machine } : {}) });
  run("space.select", { id: out.space });
  selectWorktree({ id: out.space, name, folder }, { path: folder, repo: name });
  const now = JSON.parse((await exec("herdr-app", ["ls"]).catch(() => ({ stdout: "" }))).stdout || "{}").spaces?.find((x) => x.id === out.space);
  if (now && !now.named) {
    logSpace("rename", out.space, "assistant.js createSpace (New space)", { to: name });
    await app("space.rename", { id: out.space, name }).catch(() => {});
  }
  if (icon) setShared("collie.spaceIcons", { ...(shared("collie.spaceIcons") ?? {}), [out.space]: icon });
  if (settings === null) return out.space;
  await openAssistant({ id: out.space, tabs: [], active: true, folder }, true, settings);
  if (out.terminal && out.tab && (await freshShell(out.terminal)))
    await app("tab.close", { id: out.tab, confirmed: true }).catch(() => {});
  return out.space;
}

// A machine's home space (HERD-51): the space at its home folder, whose Assistant also looks after
// the machine (collie's home round). Made when missing, with its Assistant tab, and the view
// goes back to where the person was: Herdr's space.new shows the new space.
export async function makeHomeSpace(machine = null) {
  const at = await homeOf(machine);
  if (!at) throw new Error(`Couldn't reach ${machine}.`);
  const mine = (s) => (s.machine ?? null) === machine && s.folder === at;
  const all = JSON.parse((await exec("herdr-app", ["ls"]).catch(() => ({ stdout: "" }))).stdout || "{}").spaces ?? [];
  const there = all.find(mine);
  if (there) {
    if (!assistantTab(there)) await openAssistant(there, false);
    return there.id;
  }
  const was = focused();
  const out = await app("space.new", { folder: at, ...(machine ? { machine } : {}) });
  try {
    await openAssistant({ id: out.space, tabs: [], active: false, folder: at }, false);
    if (out.terminal && out.tab && (await freshShell(out.terminal)))
      await app("tab.close", { id: out.tab, confirmed: true }).catch(() => {});
  } finally {
    if (was?.space) run("space.select", { id: was.space });
    if (was?.pane) run("pane.focus", { pane: was.pane });
  }
  return out.space;
}

// A shell nobody used: the shell itself in the foreground, at its first prompt (a line or two, or under a login message).
// A shell still starting is waited for, up to 3 s.
async function freshShell(address) {
  for (let i = 0; i < 12; i++) {
    const fresh = await shellState(address);
    if (fresh !== null) return fresh;
    await exec("sleep", ["0.25"]);
  }
  return false;
}

// true: a fresh shell; false: used, or not a shell; null: no foreground program yet.
async function shellState(address) {
  try {
    const k = JSON.parse((await exec("hc", ["get", address, "--json"])).stdout);
    if (k.state !== "live") return false;
    if (!k.foreground?.argv?.length) return null;
    const fg = k.foreground.argv[0].split("/").pop().replace(/^-/, "");
    if (!["bash", "zsh", "fish", "sh", "dash", "nu", "elvish", "xonsh", "pwsh"].includes(fg)) return false;
    const screen = (await exec("hc", ["read", address, "--lines", "40"])).stdout.split("\n").filter((l) => l.trim());
    // A login message above it (another machine's motd) is no use: still fresh while its one
    // prompt is the last line, with nothing typed or run after it.
    const prompt = (l) => /[$#%>❯]\s*$/.test(l);
    return screen.length <= 2 || (prompt(screen[screen.length - 1]) && screen.filter(prompt).length === 1);
  } catch { return null; }
}

// What Herdr calls an unnamed space in `folder` (on `machine`): its repo, else the folder, ~ at home.
async function placeName(folder, machine = null) {
  if (folder === (await homeOf(machine).catch(() => null))) return "Home";
  const top = (await exec("git", ["-C", folder, "rev-parse", "--show-toplevel"], machine ? { on: machine } : {}).catch(() => null))?.stdout.trim();
  return (top || folder).split("/").filter(Boolean).pop() ?? folder;
}

// Opens a space's assistant tab from a mod about to close: the tab bar does it (watchNewSpaces).
// show false: the view stays where it is.
export const requestAssistant = (space, show = true) => setShared("assistant.openreq", { space: space.id, show, at: Date.now() });

// Slot records whose chat pane is still there (judged once this computer's layout has loaded).
function liveSlots() {
  const slots = shared("assistant.slots") ?? {};
  if (machines().find((m) => m.name == null)?.layout !== "ready") return slots;
  const have = new Set(panes().map((p) => p.pane));
  return Object.fromEntries(Object.entries(slots).filter(([, s]) => !s.pane || have.has(s.pane)));
}

// Whether a machine runs a Shepherdr window of its own (its herdr-app home has mods): that window
// gives its own new spaces their Assistant, so this one leaves them be. Asked once per machine.
const ownWindow = new Map();
function hasOwnWindow(machine) {
  if (!ownWindow.has(machine)) {
    ownWindow.set(machine, null);
    exec("sh", ["-c", 'test -d "${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods"'], { on: machine })
      .then((r) => ownWindow.set(machine, r.code === 0), () => ownWindow.delete(machine));
  }
  return ownWindow.get(machine);
}
// Other machines whose layout was ready at the last look: one coming back has its spaces noted
// again, so spaces made there while it was away are left alone.
const wasReady = new Set();

// Called from the tab bar's render: every new space gets a assistant tab, on this computer and on
// other machines (one with a Shepherdr window of its own sees to its own). Spaces there when this
// first ran, made while it was off, or made on a machine while it was away, are left alone.
export function watchNewSpaces(spaces) {
  if (machines().find((m) => m.name == null)?.layout !== "ready") return;
  // A menu that closes at once (the + menu, a space's Start Assistant) asks the tab bar to open a
  // assistant tab for it.
  const req = shared("assistant.openreq");
  if (req) {
    setShared("assistant.openreq", null);
    const space = spaces.find((s) => s.id === req.space);
    if (space && Date.now() - req.at < 10000 && !assistantTab(space)) openAssistant(space, req.show !== false);
  }
  // Asked for while its machine was offline (openAssistant): it opens once the machine is back,
  // where the view is; a space gone since, or a wish older than a week, is dropped.
  const pending = shared("assistant.pending");
  if (pending && Object.keys(pending).length) {
    const left = {};
    for (const [id, w] of Object.entries(pending)) {
      const space = spaces.find((s) => s.id === id);
      if (Date.now() - (w.at ?? 0) > 7 * 86400000) continue;
      if (!space ? !machineReady(machineOfSpace(id)) : !machineReady(space.machine)) { left[id] = w; continue; }
      if (space && !assistantTab(space)) openAssistant(space, false, w.settings ?? null);
    }
    if (Object.keys(left).length !== Object.keys(pending).length) setShared("assistant.pending", left);
  }
  // Settings > Machines turned a machine's Home Assistant on: its home space, made if missing.
  const home = shared("home.makereq");
  if (home) {
    setShared("home.makereq", null);
    if (Date.now() - home.at < 10000) makeHomeSpace(home.machine ?? null)
      .catch((e) => toast({ title: "Home space wasn't made", body: plainError(e), level: "error" }));
  }
  const fresh = watchRemoteSpaces(spaces);
  const mine = spaces.filter((s) => !s.machine && !s.id.includes("/"));
  const seen = shared("assistant.seen");
  if (!Array.isArray(seen)) setShared("assistant.seen", mine.map((s) => s.id));
  else {
    const here = mine.filter((s) => !seen.includes(s.id));
    if (here.length || seen.some((id) => !mine.some((s) => s.id === id))) {
      setShared("assistant.seen", mine.map((s) => s.id));
      const slots = shared("assistant.slots") ?? {}, kept = liveSlots();
      if (Object.keys(kept).length !== Object.keys(slots).length) setShared("assistant.slots", kept);
    }
    fresh.unshift(...here);
  }
  if (!fresh.length) return;
  // A space the New space dialog is making gets its assistant (or none) from the dialog.
  if (!autoAssistant() || Date.now() - (shared("assistant.creating") ?? 0) < 15000) return;
  // A new space's first tab appears with it: once it has one, the assistant goes in front. The
  // person lands in it when the new space is the one they're looking at; a space made elsewhere
  // (an agent's) leaves the view where it was.
  for (const s of fresh) if (s.tabs.length && !assistantTab(s)) openAssistant(s, s.active);
}

// Other machines' new spaces, as watchNewSpaces does this computer's: shared
// "assistant.seen.remote" = { [machine]: [space ids] }, noted while its layout is ready.
function watchRemoteSpaces(spaces) {
  const seen = shared("assistant.seen.remote") ?? {};
  let next = null, fresh = [];
  for (const m of machines()) {
    if (m.name == null) continue;
    if (m.layout !== "ready") { wasReady.delete(m.name); continue; }
    const mine = spaces.filter((s) => s.machine === m.name).map((s) => s.id);
    const before = seen[m.name];
    const back = !wasReady.has(m.name);
    wasReady.add(m.name);
    if (!Array.isArray(before) || back) {
      if (JSON.stringify(before) !== JSON.stringify(mine)) (next ??= { ...seen })[m.name] = mine;
      continue;
    }
    const add = mine.filter((id) => !before.includes(id));
    if (!add.length && before.every((id) => mine.includes(id))) continue;
    // Not known yet whether it has a window of its own: looked at again next time.
    if (add.length && hasOwnWindow(m.name) === null) continue;
    (next ??= { ...seen })[m.name] = mine;
    if (!hasOwnWindow(m.name)) fresh.push(...spaces.filter((s) => add.includes(s.id)));
  }
  if (next) setShared("assistant.seen.remote", next);
  return fresh;
}

// The task (collie) an agent works on: its key, or null.
export const taskOf = (k) => k?.labels?.[LABELS.task] ?? null;

// Restarts a task's agent in its tab through collie, as `agentKey` or as it was.
export const switchTask = (k, agentKey) =>
  script("task", [taskOf(k), k.foreground?.cwd ?? k.cwd, parentOf(k) ?? "", ...(agentKey ? [agentKey] : [])]);

// Closing a Assistant parks it and closes the tab without ending its session. Closing a
// space's last non-Assistant tab enters Close Space confirmation.
export function closeTab(tabId) {
  const c = assistantIn(tabId);
  if (c) {
    // × hides the Assistant; it does not end the session. Park first, let Herdr apply it, then remove
    // the tab (the chat pane would otherwise keep an empty Assistant tab behind).
    const script = `herdr-app do terminal.park --terminal ${c.address} >/dev/null 2>&1; sleep 0.8; herdr-app do tab.close --id ${tabId} >/dev/null 2>&1`;
    exec("sh", ["-c", script]).catch(() => {});
    return;
  }
  const space = allSpaces().find((s) => s.tabs.some((x) => x.id === tabId));
  if (space?.tabs.length === 1) return closeSpace(space.id);
  run("tab.close", { id: tabId });
}

// Rename a tab: Herdr's prompt (mods/prompt), its field holding the name given (empty when nobody
// named it: it keeps its number), its hint showing the name it has.
export function renameTab(tab) {
  openOverlay({ mod: "prompt", kind: "dialog", width: 400, props: { title: "Rename tab",
    value: tab?.named ? tab.name : "", hint: `Now: ${tab?.name ?? "Tab"}`, command: { name: "tab.rename", args: { id: tab?.id } } } });
}

// A space's Rename: Herdr's prompt (as Rename tab uses), its field holding the name given (empty
// when nobody named it: the name stays). Close asks Herdr's confirm (mods/confirm) before
// Herdr's close.
export function renameSpace(id) {
  const space = allSpaces().find((s) => s.id === id);
  openOverlay({ mod: "prompt", kind: "dialog", width: 400, props: { title: "Rename space",
    value: space?.named ? space.name : "", hint: `Now: ${space?.name ?? "Space"}`, command: { name: "space.rename", args: { id } } } });
}
export function closeSpace(id) {
  const space = allSpaces().find((s) => s.id === id);
  openOverlay({ mod: "collie-close-space", kind: "dialog", width: 440, height: 260,
    props: { space: { id, name: space?.name ?? "Space", folder: space?.folder, machine: space?.machine ?? null } } });
  logSpace("close", id, "assistant.js closeSpace (asks in collie-close-space)");
}

// An element's place in the window, from a mouse event on it: { x, y, width, height }.
export const rectOf = (e) => ({ x: e.position.x - (e.local_position?.x ?? 0), y: e.position.y - (e.local_position?.y ?? 0),
  width: e.bounds?.width ?? 0, height: e.bounds?.height ?? 0 });

// Where a submenu `width` wide opens beside a menu `menu` wide, at the row it belongs to: right of
// the menu when it fits before `right` (the window's right edge, if known), else left of it; its
// first row level with that row (menus pad their rows by 5 px). Kept inside the window.
export function besideRow(row, menu, width, right) {
  const left = row.x - 5, edge = left + menu;
  const fits = right != null && edge + 4 + width <= right - 8;
  let x = fits ? edge + 4 : left - 4 - width;
  if (x < 8) x = right != null ? Math.min(edge + 4, right - 8 - width) : edge + 4;
  return { x: Math.max(8, x), y: Math.max(8, row.y - 5) };
}

// Ends a assistant's tab; "stop" ends its workers first.
