// A Task terminal started with --outlive-parent keeps working after the terminal that
// launched it is gone, so the Agents view has to place it: its herdr.coordinator label
// names the Coordinator tab it was started from, and that tab's Coordinator is the agent
// it reports to. Only when no Coordinator is left to hang it under does it get a row of
// its own, so a live Driver never disappears from the list.
import { statusWord } from "./terminal-status.js";
import { LABELS } from "./labels.js";

export { statusWord };

// Re-parents a live Task terminal whose parent is gone onto its Coordinator, leaving every
// other terminal — and every Task terminal that still has a live parent — untouched.
export function withTaskParents(all) {
  const byAddr = new Map(all.map((t) => [t.address, t]));
  const live = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
  const byTab = new Map();
  const bySpace = new Map();
  for (const t of live.values()) {
    const tab = t.labels?.[LABELS.coordinatorTab];
    if (tab) byTab.set(tab, t.address);
    const space = t.labels?.[LABELS.coordinatorSpace];
    if (space && t.labels?.[LABELS.role] === "coordinator") bySpace.set(space, t.address);
  }
  // A Coordinator that already reports to this terminal would close a loop the tree walk
  // could never leave, so it is never made its parent.
  const reportsTo = (from, target) => {
    const seen = new Set();
    for (let at = from; at && !seen.has(at); at = byAddr.get(at)?.parent ?? null) {
      if (at === target) return true;
      seen.add(at);
    }
    return false;
  };
  return all.map((t) => {
    if (t.state !== "live" || !t.labels?.[LABELS.task]) return t;
    if (t.parent && live.has(t.parent)) return t;
    const coord = byTab.get(t.labels[LABELS.coordinator]) ?? bySpace.get(t.labels[LABELS.taskSpace]);
    if (!coord || coord === t.address || coord === t.parent || reportsTo(coord, t.address)) return t;
    return { ...t, parent: coord };
  });
}

// Rows for the Task terminals that still have no listed parent after withTaskParents():
// neither a pane agent, nor Chat-parked, nor pane-owned, nor a child of a listed agent.
// `subrows` is false when the sidebar is too narrow to draw a tree at all: a Driver that
// would hang under its Coordinator then needs a row of its own, or it would vanish.
export function taskAgentRows(all, known, own, spaceNames = new Map(), subrows = true) {
  const out = [];
  for (const k of all) {
    if (k.state !== "live" || !k.labels?.[LABELS.task]) continue;
    if (known.has(k.address) || own.has(k.address)) continue;
    if (subrows && k.parent && known.has(k.parent)) continue;
    const space = k.labels[LABELS.taskSpace] ?? null;
    out.push({
      address: k.address, pane: null, space, space_name: spaceNames.get(space) ?? "",
      tab: null, tab_index: 0, tab_name: "", status: statusWord(k), app: k.report?.app ?? null,
      program: k.program, title: k.title ?? "", seq: k.turn ?? 0, focused: false,
      pinned: Boolean(k.labels[LABELS.pinned]),
    });
  }
  return out;
}
