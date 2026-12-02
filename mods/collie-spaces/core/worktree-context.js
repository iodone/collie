// Pure checkout-context rules; Herdr dependencies stay in lib/worktree-context.js.
export function spacePlace(space, all = []) {
  if (!space) return null;
  const tabs = new Set((space.tabs ?? []).map((tab) => tab.id));
  return all.find((pane) => tabs.has(pane.tab) && pane.cwd)?.cwd || space.folder || null;
}

export function resolveWorktreeLocation({ space, focus, panes: all, selected }) {
  const pane = focus?.pane ? all.find((candidate) => candidate.pane === focus.pane) : null;
  const on = focus?.pane === null
    ? (focus.terminal?.includes("/") ? focus.terminal.split("/")[0] : null)
    : space?.machine ?? null;
  return { space, cwd: selected?.path || pane?.cwd || focus?.cwd || space?.folder, on };
}

export const worktreeKey = (location) => JSON.stringify([location?.on ?? null, location?.cwd ?? null]);
