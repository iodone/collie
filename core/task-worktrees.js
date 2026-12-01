export function taskWorktrees(groups, space) {
  const out = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const task of group?.tasks ?? []) {
      if (!task?.worktree || task.state === "done") continue;
      if (task.space === space.id) out.push(task);
    }
  }
  return out.sort((a, b) => String(a.ref).localeCompare(String(b.ref)));
}
