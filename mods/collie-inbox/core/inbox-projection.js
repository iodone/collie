// Tasks without Decisions are synthetic Work. Canonical refs alone deduplicate the two sources.
// Shared by CollieService and the Inbox adapter; this projection writes nothing.
export function orphanTickets(decisions, groups) {
  const linked = new Set(decisions.map((decision) => decision?.run?.task_ref).filter(Boolean).map(String));
  const out = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const task of group?.tasks ?? []) {
      if (!task.space || !task.ref || linked.has(String(task.ref))) continue;
      const at = task.done_at ?? task.ready_at ?? task.started_at ?? task.created_at ?? task.agents?.at(-1)?.at ?? Date.now();
      const done = task.state === "done";
      const project = String(group.folder ?? "").split("/").filter(Boolean).pop() || null;
      out.push({
        id: `task:${task.ref}`,
        ...(project ? { project } : {}),
        state: done ? "settled" : "open",
        decided_at: new Date(at).toISOString(),
        ...(done ? { settled: { at: new Date(at).toISOString(), outcome: "done" } } : {}),
        space: task.space,
        title: task.title ?? task.ref,
        why: task.why ?? null,
        synthetic: true,
        run: { task_ref: task.ref },
      });
    }
  }
  return out;
}
