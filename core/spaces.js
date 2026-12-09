// What the window needs to know about the spaces' chats: the core labels an agent and its chat pane
// are marked with (herdr.chat, herdr.chat.read, herdr.chat.slot), and which machine an address
// belongs to. The window gets the spaces themselves from Herdr (spaces()).
// Shared core: the source is core/spaces.js; bin/collie-sync copies it into the mods in lib/COPIES.

export const READ = "herdr.chat.read";
export const machineOf = (address) => (String(address).includes("/") ? String(address).split("/")[0] : null);

// The chat pane an agent is parked behind: its core label herdr.chat. Like every label, it holds the id its own
// machine gives the pane (no "<machine>/" in front), so every window and the service read the same pane whatever
// they call that machine. A window that wrote its own "<machine>/<pane>" made another window miss the pane and
// end the agent as one whose chat had closed (#761).
export const CHAT = "herdr.chat";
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
export const SLOT = "herdr.chat.slot";
export const slotOf = (k) => k?.labels?.[SLOT] ?? null;

// Resolve only the Space's Coordinator chat, never whichever chat happens to be focused.
export function coordinatorChatTarget(space, terms, ps, slots = {}) {
  if (!space) return null;
  const local = String(space.id).split("/").pop();
  const machine = space.machine ?? null;
  // The tab of a Coordinator whose chat pane is not loaded: Herdr loads tabs lazily, so the pane
  // is missing until someone opens that tab. Saying which tab is more use than "unavailable".
  let unloaded = null;
  for (const k of terms) {
    if (k.state !== "live" || machineOf(k.address) !== machine) continue;
    // A Coordinator terminal says so itself: herdr.coordinator.space, or the role label. A task
    // terminal in the same Space carries herdr.space and herdr.tab, and is never a Coordinator:
    // matching those sent Reply to the task's tab instead of the Coordinator's.
    const role = k.labels?.["herdr.role"] === "coordinator";
    const owned = k.labels?.["herdr.coordinator.space"] ?? (role ? k.labels?.["herdr.space"] : null) ?? null;
    if (owned === null || ![space.id, local].includes(owned)) continue;
    const direct = chatPane(k);
    const tab = k.labels?.["herdr.coordinator.tab"] ?? (role ? k.labels?.["herdr.tab"] : null) ?? null;
    // The chat pane this terminal claims, else a chat pane in its tab that no other live terminal
    // claims: a tab can hold more than one chat, and the Coordinator's is the unclaimed one.
    const claimed = new Set(terms.filter((x) => x.state === "live").map((x) => chatPane(x)).filter(Boolean));
    const inTab = ps.filter((p) => p.mod === "collie-chat" && p.tab === tab);
    const chat = (direct && ps.find((p) => p.pane === direct && p.mod === "collie-chat"))
      ?? inTab.find((p) => !claimed.has(p.pane))
      ?? inTab[0];
    if (chat) return { pane: chat.pane, tab: chat.tab, terminal: k.address ?? null };
    if (tab) unloaded = { pane: null, tab, terminal: k.address ?? null };
  }
  for (const record of Object.values(slots)) {
    const chat = record?.space === space.id && ps.find((p) => p.mod === "collie-chat" && p.pane === record.pane);
    if (chat) return { pane: chat.pane, tab: chat.tab, terminal: null };
  }
  return unloaded;
}
