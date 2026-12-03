import { shared, setShared, run, spaces, panes, focused } from "herdr";
import { spacePlace as resolveSpacePlace, resolveWorktreeLocation } from "../core/worktree-context.js";
export { resolveWorktreeLocation, worktreeKey } from "../core/worktree-context.js";

const KEY = "collie.space.worktree";
const REGISTRY = "collie.space.worktrees";

export function selectedWorktree(spaceId) {
  return spaceId ? shared(KEY)?.[spaceId] ?? null : null;
}

export function manualWorktrees(spaceId) {
  return spaceId ? Object.values(shared(REGISTRY)?.[spaceId] ?? {}) : [];
}

// Explicit UI actions own this list. Task worktrees stay in the Task store and never enter it.
export function registerWorktree(space, worktree) {
  if (!space?.id || !worktree?.path) return;
  const all = shared(REGISTRY) ?? {};
  const current = all[space.id] ?? {};
  setShared(REGISTRY, { ...all, [space.id]: { ...current, [worktree.path]: {
    path: worktree.path, repo: worktree.repo ?? space.name, branch: worktree.branch ?? null, origin: "manual",
  } } });
}

export function forgetWorktree(spaceId, path) {
  const all = shared(REGISTRY) ?? {}, current = all[spaceId] ?? {};
  if (!current[path]) return;
  const next = { ...current };
  delete next[path];
  setShared(REGISTRY, { ...all, [spaceId]: next });
}

export function spacePlace(space, all = panes()) {
  return resolveSpacePlace(space, all);
}

export function worktreeLocation() {
  const space = spaces().find((candidate) => candidate.active);
  return resolveWorktreeLocation({ space, focus: focused(), panes: panes(), selected: selectedWorktree(space?.id) });
}

export function selectWorktree(space, worktree, showFiles = true) {
  if (!space?.id || !worktree?.path) return;
  setShared(KEY, { ...(shared(KEY) ?? {}), [space.id]: { path: worktree.path, repo: worktree.repo ?? space.name, branch: worktree.branch ?? null } });
  if (showFiles) {
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
  }
}

export function terminalTarget(space) {
  const selected = selectedWorktree(space?.id);
  const base = space?.folder?.split(/[\\/]/).filter(Boolean).pop();
  return {
    space: space?.id,
    folder: selected?.path ?? space?.folder,
    name: selected?.repo ?? base ?? space?.name,
  };
}
