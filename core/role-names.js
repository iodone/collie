import { LABELS } from "./labels.js";
export const taskRefFromName = (name) => /^(?:[a-z]+-)?([a-z][a-z0-9]*)-(\d+)(?:-|$)/i.exec(String(name ?? ""))?.slice(1, 3).join("-").toUpperCase() ?? null;

export const publicRole = (role) => role === "assistant" ? "Assistant" : ["reviewer", "verifier"].includes(role) ? `${role[0].toUpperCase()}${role.slice(1)}` : role === "driver" ? "Driver" : "Worker";

export function roleName(role, task = null) {
  return task ? `${publicRole(role)}@${task}` : publicRole(role);
}

export function terminalRoleName(terminal, task = null) {
  const role = terminal?.labels?.[LABELS.role] ?? null;
  const ref = task ?? terminal?.ref ?? taskRefFromName(terminal?.name);
  return roleName(role, ref);
}

export function taskAgentName(terminal, all = []) {
  const role = terminal?.labels?.[LABELS.role];
  const task = terminal?.labels?.[LABELS.task] ?? null;
  // The Task's own terminal drives it; one launched from another of its terminals is a worker,
  // whatever role label it carries — a sub-agent usually carries none, and read by label alone it
  // becomes a second driver.
  const parent = terminal?.parent ? all.find((k) => k.address === terminal.parent) : null;
  const worker = Boolean(parent && task && parent.labels?.[LABELS.task] === task);
  const primary = !role || ["driver", "worker", "helper"].includes(role);
  return roleName(primary ? (worker ? "worker" : "driver") : role, terminal?.ref ?? taskRefFromName(terminal?.name));
}
