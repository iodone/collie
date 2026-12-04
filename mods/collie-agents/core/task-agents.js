// A live Task terminal that has no pane, no Chat pane and no listed parent is in neither
// agents() nor the tree: a Driver launched with --outlive-parent keeps working after the
// terminal that started it is gone, and the Agents view would show nothing for it.
// Terminals already listed (a pane agent or a Chat-parked one) and those whose parent is
// listed stay exactly as they were.
const WORD = ["working", "blocked", "done", "idle"];

// The host hands status as a word or as { app, state }; an error needs a human.
export const statusWord = (k) => {
  const s = typeof k?.status === "string" ? k.status : k?.status?.state ?? null;
  return s === "error" ? "blocked" : WORD.includes(s) ? s : "idle";
};

export function taskAgentRows(all, known, own, spaceNames = new Map()) {
  const out = [];
  for (const k of all) {
    if (k.state !== "live" || !k.labels?.["herdr.task"]) continue;
    if (known.has(k.address) || own.has(k.address)) continue;
    if (k.parent && known.has(k.parent)) continue;
    const space = k.labels["herdr.task.space"] ?? null;
    out.push({
      address: k.address, pane: null, space, space_name: spaceNames.get(space) ?? "",
      tab: null, tab_index: 0, tab_name: "", status: statusWord(k), app: k.report?.app ?? null,
      program: k.program, title: k.title ?? "", seq: k.turn ?? 0, focused: false,
      pinned: Boolean(k.labels["herdr.pinned"]),
    });
  }
  return out;
}
