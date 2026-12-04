const root = (home) => String(home ?? "").replace(/\/+$/, "");
export const coordinatorPath = (home) => `${root(home)}/.config/collie/coordinator.json`;

const object = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});

/**
 * Merge the Coordinator runner into coordinator.json. `space` names the Space layer to write;
 * without one it writes Everywhere's. A null or "" value deletes that field at that layer.
 */
export function mergeCoordinator(value, patch, space = null) {
  if (patch.cli !== undefined && !["claude", "codex"].includes(patch.cli)) throw new Error("CLI must be claude or codex");
  if (patch.effort != null && !["none", "minimal", "lowest", "low", "medium", "high", "xhigh", "max", "ultra"].includes(patch.effort)) throw new Error("invalid effort");
  const current = object(value);
  const runner = { ...object(space ? object(current.spaces)[space]?.coordinator : current.everywhere?.coordinator) };
  for (const [key, item] of Object.entries(patch)) {
    if (item === "" || item === null || item === undefined) delete runner[key];
    else if (key === "model") runner.model = String(item || "default").trim() || "default";
    else if (key === "fast") runner.fast = Boolean(item);
    else runner[key] = item;
  }
  if (!space) {
    const everywhere = { ...object(current.everywhere) };
    if (Object.keys(runner).length) everywhere.coordinator = runner;
    else delete everywhere.coordinator;
    const next = { ...current };
    if (Object.keys(everywhere).length) next.everywhere = everywhere;
    else delete next.everywhere;
    return next;
  }
  const spaces = { ...object(current.spaces) };
  const own = { ...object(spaces[space]) };
  if (Object.keys(runner).length) own.coordinator = runner;
  else delete own.coordinator;
  if (Object.keys(own).length) spaces[space] = own;
  else delete spaces[space];
  const next = { ...current };
  if (Object.keys(spaces).length) next.spaces = spaces;
  else delete next.spaces;
  return next;
}

export const taskSettingsPath = (home) => `${root(home)}/.config/collie/settings.json`;

/**
 * Merge one role's runner into settings.json's layered schema. `space` names the Space layer to
 * write (spaces[space].roles[role]); without one it writes Everywhere's. A null or "" value
 * deletes that field, and a role left with nothing is removed so it inherits again.
 */
export function mergeRole(value, role, patch, space = null) {
  const current = object(value);
  const layer = space ? object(object(current.spaces)[space]) : object(current.everywhere);
  const roles = { ...object(layer.roles) };
  const runner = { ...object(roles[role]) };
  for (const [key, item] of Object.entries(patch)) {
    if (item === "" || item === null || item === undefined) delete runner[key];
    else runner[key] = item;
  }
  if (Object.keys(runner).length) roles[role] = runner;
  else delete roles[role];
  const nextLayer = { ...layer };
  if (Object.keys(roles).length) nextLayer.roles = roles;
  else delete nextLayer.roles;
  if (!space) {
    const next = { ...current };
    if (Object.keys(nextLayer).length) next.everywhere = nextLayer;
    else delete next.everywhere;
    return next;
  }
  const spaces = { ...object(current.spaces) };
  if (Object.keys(nextLayer).length) spaces[space] = nextLayer;
  else delete spaces[space];
  const next = { ...current };
  if (Object.keys(spaces).length) next.spaces = spaces;
  else delete next.spaces;
  return next;
}
