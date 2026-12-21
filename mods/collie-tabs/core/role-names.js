import { LABELS } from "./labels.js";
export const taskRefFromName = (name) => /^(?:[a-z]+-)?([a-z][a-z0-9]*)-(\d+)(?:-|$)/i.exec(String(name ?? ""))?.slice(1, 3).join("-").toUpperCase() ?? null;

// Every name is a role name. A terminal with no role of its own — a sub-agent the driver launched
// without a role label, or one labelled with the generic `worker` — is a Helper: "Worker" is not a
// name this UI shows.
export const publicRole = (role) => role === "assistant" ? "Assistant"
  : role === "driver" ? "Driver"
  : role === "worker" || !role ? "Helper"
  : `${role[0].toUpperCase()}${role.slice(1)}`;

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
  // The Task's own terminal drives it; one launched from another of its terminals is a helper,
  // whatever role label it carries — a sub-agent usually carries none, and read by label alone it
  // becomes a second driver.
  const parent = terminal?.parent ? all.find((k) => k.address === terminal.parent) : null;
  const worker = Boolean(parent && task && parent.labels?.[LABELS.task] === task);
  const primary = !role || ["driver", "worker", "helper"].includes(role);
  return roleName(primary ? (worker ? "helper" : "driver") : role, terminal?.ref ?? taskRefFromName(terminal?.name));
}
