// Pure tab-attention projections; Herdr and shared-state reads stay in inbox-engine.js.
const prefixed = (machine, address) => machine && address && !String(address).includes("/") ? `${machine}/${address}` : address ?? null;

export function readyTaskRows(groups, machine = null) {
  const tasks = [];
  for (const group of Array.isArray(groups) ? groups : []) for (const task of group.tasks ?? []) {
    if (task.state !== "ready") continue;
    const last = task.agents?.at(-1);
    tasks.push({ kind: task.state, machine, folder: group.folder, name: group.name, ref: task.ref ?? `#${task.id}`,
      title: task.title, space: prefixed(machine, task.space), tab: prefixed(machine, task.tab),
      live: (task.live ?? []).map((agent) => prefixed(machine, agent.address)),
      at: task.ready_at ?? last?.ended ?? last?.at ?? task.started_at ?? task.created_at ?? 0 });
  }
  return tasks;
}

export function readyTasks(tasks, terminals) {
  const blocked = new Set(terminals.filter((terminal) => terminal.status === "blocked").map((terminal) => terminal.address));
  return (tasks ?? []).filter((task) => task.kind === "ready" && !task.live?.some((agent) => blocked.has(agent)));
}
