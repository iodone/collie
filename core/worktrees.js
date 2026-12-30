const clean = (path) => String(path ?? "").replace(/\/+$/, "");
const branchName = (branch) => branch?.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch ?? null;

export function parseWorktreeList(text) {
  return String(text ?? "").trim().split(/\n\s*\n/).filter(Boolean).map((block) => {
    const record = { path: null, head: null, branch: null, detached: false };
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) record.path = line.slice("worktree ".length);
      else if (line.startsWith("HEAD ")) record.head = line.slice("HEAD ".length);
      else if (line.startsWith("branch ")) record.branch = branchName(line.slice("branch ".length));
      else if (line === "detached") record.detached = true;
      else if (line.startsWith("prunable")) record.prunable = true;
    }
    return record;
  }).filter((record) => record.path);
}

// The Space sidebar is a projection of explicit manual registrations and Task facts.
// It never discovers work by scanning a working directory or guessing nested repositories.
export function projectSpaceWorktrees(spaceId, taskGroups, manual = [], machine = null) {
  const rows = new Map();
  const localSpace = String(spaceId ?? "").split("/").pop();
  for (const worktree of Array.isArray(manual) ? manual : []) {
    if (!worktree?.path) continue;
    rows.set(clean(worktree.path), { ...worktree, path: clean(worktree.path), task: null });
  }
  for (const group of Array.isArray(taskGroups) ? taskGroups : []) {
    if ((group.machine ?? null) !== machine) continue;
    for (const task of group?.tasks ?? []) {
      if (!task?.worktree || ![spaceId, localSpace].includes(task.space) || task.state === "done") continue;
      const path = clean(task.worktree);
      rows.set(path, { path, branch: task.branch ?? rows.get(path)?.branch ?? null, task, repo: group.folder });
    }
  }
  return [...rows.values()].sort((a, b) => String(a.task?.ref ?? a.branch ?? a.path).localeCompare(String(b.task?.ref ?? b.branch ?? b.path)));
}

// Closing a Space removes its checkouts only after every one is known clean.
export async function removeWorktrees(records, inspect) {
  // A prunable record points at a checkout that is already gone: there is no status to read and
  // no directory to remove. The Space close runs `git worktree prune` to drop the stale entry.
  const checkouts = (Array.isArray(records) ? records : []).slice(1).filter((record) => record && !record.prunable);
  const errors = [];
  for (const record of checkouts) {
    const status = await inspect(record);
    if (status.error) errors.push(`${record.path}: ${status.error.message}`);
  }
  if (errors.length) throw new Error(errors.join("\n"));
  for (const { path } of checkouts) {
    const result = await inspect({ path, remove: true });
    if (result.error) errors.push(`${path}: ${result.error.message}`);
  }
  if (errors.length) throw new Error(errors.join("\n"));
}
