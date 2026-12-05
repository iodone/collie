import { LABELS } from "./labels.js";
export const taskRefFromName = (name) => /^(?:[a-z]+-)?([a-z][a-z0-9]*)-(\d+)(?:-|$)/i.exec(String(name ?? ""))?.slice(1, 3).join("-").toUpperCase() ?? null;

export const publicRole = (role) => role === "coordinator" ? "Coordinator" : ["reviewer", "verifier"].includes(role) ? `${role[0].toUpperCase()}${role.slice(1)}` : role === "driver" ? "Driver" : "Worker";

export function roleName(role, task = null) {
  return task ? `${publicRole(role)}@${task}` : publicRole(role);
}

export function terminalRoleName(terminal, task = null) {
  const role = terminal?.labels?.[LABELS.role] ?? null;
  const ref = task ?? terminal?.ref ?? taskRefFromName(terminal?.name);
  return roleName(role, ref);
}

export function taskAgentName(terminal) {
  const role = terminal?.labels?.[LABELS.role];
  const primary = !role || ["driver", "worker", "helper"].includes(role);
  return roleName(primary ? "driver" : role, terminal?.ref ?? taskRefFromName(terminal?.name));
}
