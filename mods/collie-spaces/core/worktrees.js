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

export function mountedWorktrees(records, taskGroups) {
  const tasks = new Map();
  for (const group of Array.isArray(taskGroups) ? taskGroups : []) {
    for (const task of group?.tasks ?? []) {
      if (!task?.worktree) continue;
      const key = clean(task.worktree);
      const previous = tasks.get(key);
      if (!previous || previous.state === "done") tasks.set(key, task);
    }
  }
  return (Array.isArray(records) ? records : []).slice(1).flatMap((record) => {
    if (record.prunable) return [];
    const task = tasks.get(clean(record.path)) ?? null;
    if (task?.state === "done") return [];
    return [{ ...record, task }];
  }).sort((a, b) => String(a.task?.ref ?? a.branch ?? a.path).localeCompare(String(b.task?.ref ?? b.branch ?? b.path)));
}

// Closing a Space removes its checkouts only after every one is known clean.
export async function removeWorktrees(records, inspect) {
  const checkouts = (Array.isArray(records) ? records : []).slice(1);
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
