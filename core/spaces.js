import { LABELS } from "./labels.js";
// What a mod needs to know about the spaces' chats: the core labels an agent and its chat pane
// are marked with (herdr.chat, herdr.chat.read, herdr.chat.slot), which machine an address
// belongs to, a space's Coordinator, and whether it has something new. The mods get the spaces
// themselves from Herdr (spaces()).
// Shared core: the source is core/spaces.js; bin/collie-sync copies it into the mods in lib/COPIES.

export const READ = LABELS.chatRead;
export const machineOf = (address) => (String(address).includes("/") ? String(address).split("/")[0] : null);

// The chat pane an agent is parked behind: its core label herdr.chat. Like every label, it holds the id its own
// machine gives the pane (no "<machine>/" in front), so every window and the service read the same pane whatever
// they call that machine. A window that wrote its own "<machine>/<pane>" made another window miss the pane and
// end the agent as one whose chat had closed (#761).
export const CHAT = LABELS.chat;
// What goes in herdr.chat for a chat pane (an app id: "<machine>/<pane>" for another machine's).
export const chatLabel = (pane) => (pane ? String(pane).split("/").pop() : "");
// The chat pane a terminal is parked behind, as this window's app id (null: none). Current
// labels hold a local pane id; the terminal's machine supplies the remote prefix.
export function chatPane(k) {
  const c = k?.labels?.[CHAT];
  if (!c) return null;
  const m = machineOf(k.address ?? "");
  return m ? `${m}/${c}` : c;
}

// The slot an agent was started for (a coordinator chat's, before it had an agent): herdr.chat.slot. The chat finds
// its agent again after a reload by it (mods/collie-chat slotAgent()). It holds the slot name as written.
export const SLOT = LABELS.chatSlot;
export const slotOf = (k) => k?.labels?.[SLOT] ?? null;

// Resolve only the Space's Coordinator chat, never whichever chat happens to be focused.
export function coordinatorChatTarget(space, terms, ps) {
  if (!space) return null;
  const local = String(space.id).split("/").pop();
  const machine = space.machine ?? null;
  // A Coordinator with no chat pane to be found: its terminal, with the tab it lives in, so the
  // caller can show that tab and put the chat back.
  let unloaded = null;
  for (const k of terms) {
    if (k.state !== "live" || machineOf(k.address) !== machine) continue;
    // A Coordinator terminal says so itself: herdr.coordinator.space, or the role label. A task
    // terminal in the same Space carries herdr.space and herdr.tab, and is never a Coordinator:
    // matching those sent Reply to the task's tab instead of the Coordinator's.
    const role = k.labels?.[LABELS.role] === "coordinator";
    const owned = k.labels?.[LABELS.coordinatorSpace] ?? (role ? k.labels?.[LABELS.space] : null) ?? null;
    if (owned === null || ![space.id, local].includes(owned)) continue;
    const tab = k.labels?.[LABELS.coordinatorTab] ?? (role ? k.labels?.[LABELS.tab] : null) ?? null;
    // A Coordinator has exactly one chat, and its terminal names it: herdr.chat, while that pane
    // exists. In Terminal mode the label is cleared and the chat pane is closed, so there is
    // nothing to find and the caller switches the Coordinator back to Chat.
    const named = chatPane(k);
    const chat = (named && ps.find((p) => p.pane === named && p.mod === "collie-chat"))
      ?? (tab ? ps.find((p) => p.mod === "collie-chat" && p.tab === tab) : null);
    if (chat) return { pane: chat.pane, tab: chat.tab, terminal: k.address ?? null };
    if (tab) unloaded = { pane: null, tab, terminal: k.address ?? null };
  }
  return unloaded;
}

// A space's Coordinator: the live coordinator terminal labelled for it, on the space's machine.
export function coordinatorOf(space, ts) {
  const id = String(space.id).split("/").pop();
  return ts.find((k) => k.state === "live" && k.labels?.[LABELS.role] === "coordinator"
    && k.labels?.[LABELS.coordinatorSpace] === id && machineOf(k.address) === (space.machine ?? null)) ?? null;
}

// The turn last read. Before any mark: the turn the window last saw it done at (its "collie-chat.seen").
export function readTurn(k, seen = {}) {
  const mark = Number(k.labels?.[READ]);
  return Number.isFinite(mark) ? mark : seen[k.address] ?? 0;
}

// Unread, as Slack has it: only an Coordinator counts; task chats never make a row bold.
export function isUnread(k, seen = {}, asked = 0) {
  if (!k || k.labels?.[LABELS.role] !== "coordinator") return false;
  return (k.turn ?? 0) > Math.max(readTurn(k, seen), asked);
}
