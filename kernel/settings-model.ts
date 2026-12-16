// The settings page's model: every layered key resolved with the value in force, the layer it came
// from, and whether the picked scope sets it itself. Pure. (Ported from main's service/settings.ts,
// which the settings mod reads through /settings/*; the task layer's own layering stays in
// kernel/settings.ts.)

/**
 * The one settings resolver.
 *
 * Layer order, least specific first:
 *   everywhere → machines[here] → spaces[spaceId]
 *
 * A layer is found by exact id only. A Space that is not named by id contributes nothing: there
 * is no folder fallback, so two Spaces on one folder never borrow each other's values.
 *
 * Task-store settings (max_running, base, start_notes, finish_notes) and collaboration settings
 * (role runners) resolve through the same three layers. A Project is an execution domain: it
 * names the folder a Task runs in, never a layer of its own.
 */

type Json = Record<string, any>;

export type LayerName = "default" | "everywhere" | "machine" | "space";

export const TASK_STORE_KEYS = [
  "max_running",
  "base",
  "start_notes",
  "finish_notes",
] as const;
export type TaskStoreKey = (typeof TASK_STORE_KEYS)[number];

/** The adapter's own defaults: what a Task gets when no layer sets a key. */
export const TASK_STORE_DEFAULTS: Record<TaskStoreKey, unknown> = {
  max_running: 10,
  base: "",
  start_notes: "",
  finish_notes: "",
};

/** What a Space's Coordinator pushes to the person, and whether this device shows it at all. */
export const NOTIFY_KEYS = ["level", "alerts"] as const;
export type NotifyKey = (typeof NOTIFY_KEYS)[number];
export const NOTIFY_DEFAULTS: Record<NotifyKey, unknown> = { level: "all", alerts: true };

/** A machine's own rows: what the machine hold (`kernel/machine.ts`) and the launch check
 * (`plugins/herdr/launch.ts`) read from `everywhere.machine` and `machines[<name>].machine`.
 * `start_load` is a share of the cores (1 = 100%), the two percentages are shares, and
 * `worker_memory` is in GB (0: off). */
export const MACHINE_KEYS = ["start_memory", "start_load", "start_disk", "low_priority", "worker_memory"] as const;
export type MachineKey = (typeof MACHINE_KEYS)[number];
export const MACHINE_DEFAULTS: Record<MachineKey, unknown> = {
  start_memory: 80,
  start_load: 1,
  start_disk: 90,
  low_priority: true,
  worker_memory: 0,
};

export type Target = {
  /** The machine whose layer applies; defaults to the file's own "here" (else "local"). */
  machine?: string | null;
  space?: string | null;
};

export type Resolved<T = unknown> = { value: T; source: LayerName };
export type ResolvedMap<K extends string> = Record<K, Resolved>;

const object = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : {});

/** This machine's key in `machines`: a pushed copy names it in "here". */
export function machineKey(settings: Json, machine?: string | null): string {
  return machine || (typeof settings.here === "string" && settings.here) || "local";
}

function spaceLayer(settings: Json, space?: string | null): Json {
  if (typeof space !== "string" || !space) return {};
  return object(object(settings.spaces)[space]);
}

/** The layers that apply to a target, least specific first; only layers that exist are listed. */
export function layerChain(settings: Json, target: Target = {}): { name: LayerName; layer: Json }[] {
  const chain: { name: LayerName; layer: Json }[] = [];
  const everywhere = object(settings.everywhere);
  if (Object.keys(everywhere).length) chain.push({ name: "everywhere", layer: everywhere });
  const machine = object(object(settings.machines)[machineKey(settings, target.machine)]);
  if (Object.keys(machine).length) chain.push({ name: "machine", layer: machine });
  const space = spaceLayer(settings, target.space);
  if (Object.keys(space).length) chain.push({ name: "space", layer: space });
  return chain;
}

function resolveKey(
  chain: { name: LayerName; layer: Json }[],
  section: string,
  key: string,
  fallback: unknown,
): Resolved {
  let out: Resolved = { value: fallback, source: "default" };
  for (const { name, layer } of chain) {
    const container = object(layer[section]);
    if (container[key] !== undefined && container[key] !== null) out = { value: container[key], source: name };
  }
  return out;
}

/** Task-store settings for one Space, each with the layer it came from. */
export function resolveTaskStore(settings: Json, target: Target = {}): ResolvedMap<TaskStoreKey> {
  const chain = layerChain(settings, target);
  const out = {} as ResolvedMap<TaskStoreKey>;
  for (const key of TASK_STORE_KEYS) out[key] = resolveKey(chain, "tasks", key, TASK_STORE_DEFAULTS[key]);
  return out;
}

/** The plain values a Task adapter call needs: the same resolution, without provenance. */
export function taskStoreValues(settings: Json, target: Target = {}): Record<TaskStoreKey, unknown> {
  const resolved = resolveTaskStore(settings, target);
  return Object.fromEntries(TASK_STORE_KEYS.map((key) => [key, resolved[key].value])) as Record<TaskStoreKey, unknown>;
}

/**
 * Every task-store target a Task adapter process may touch, for a process that works on several
 * (a tick over many stores): one already-resolved entry per Space, picked by exact id. A
 * single-target command passes the plain values instead.
 */
export function taskStoreForProcess(settings: Json, spaces: string[], machine?: string | null): Json {
  const target = (space?: string) => ({ space, machine: machine ?? null });
  const out: Json = {
    everywhere: Object.fromEntries(TASK_STORE_KEYS.map((key) => [key, resolveTaskStore(settings, target())[key].value])),
    spaces: {},
  };
  for (const id of spaces) out.spaces[id] = taskStoreValues(settings, target(id));
  return out;
}

/** Role runners resolve through the same layers, and merge: the last layer that sets a field wins. */
export function resolveRoleRunner(settings: Json, target: Target, role: string): Resolved<Json> {
  let out: Resolved<Json> = { value: {}, source: "default" };
  for (const { name, layer } of layerChain(settings, target)) {
    const runner = object(object(layer.roles)[role]);
    if (Object.keys(runner).length) out = { value: { ...out.value, ...runner }, source: name };
  }
  return out;
}

/** Notification settings for one Space, each with the layer it came from. */
export function resolveNotify(settings: Json, target: Target = {}): ResolvedMap<NotifyKey> {
  const chain = layerChain(settings, target);
  const out = {} as ResolvedMap<NotifyKey>;
  for (const key of NOTIFY_KEYS) out[key] = resolveKey(chain, "notify", key, NOTIFY_DEFAULTS[key]);
  return out;
}

/** A machine's rows: Everywhere's `machine`, then that machine's own. A Space is not a layer here. */
export function resolveMachine(settings: Json, machine?: string | null): ResolvedMap<MachineKey> {
  const chain = layerChain(settings, { machine: machine ?? null }).filter((entry) => entry.name !== "space");
  const out = {} as ResolvedMap<MachineKey>;
  for (const key of MACHINE_KEYS) out[key] = resolveKey(chain, "machine", key, MACHINE_DEFAULTS[key]);
  return out;
}

/** Coordinator runner: coordinator.json already merges everywhere with spaces[space]. */
export function resolveCoordinator(coordinator: Json, space?: string | null): Resolved<Json> {
  let out: Resolved<Json> = { value: {}, source: "default" };
  const everywhere = object(object(coordinator.everywhere).coordinator);
  if (Object.keys(everywhere).length) out = { value: everywhere, source: "everywhere" };
  if (typeof space === "string" && space) {
    const own = object(object(object(coordinator.spaces)[space]).coordinator);
    if (Object.keys(own).length) out = { value: { ...out.value, ...own }, source: "space" };
  }
  return out;
}

/**
 * Collie's own policy, offered as what Everywhere's Reset puts back. It is not in force by itself:
 * a scope that sets nothing runs on what it inherits, and that may be nothing at all.
 */
export const DEFAULT_POLICY = [
  "只有当对象指派给本 Space 的人、点名要本 Space 处理，或本 Space 的人明确要求时，才建 Task。",
  "仅仅因为对象的仓库被这个 Space 的来源订阅，不足以建 Task。",
  "同一对象已有活跃 Task 或 pending Request 时不重复派发。",
  "拿不准就输出 Question Request 问人；明确不是本 Space 的工作就输出 dismissed，并写清原因。",
].join("\n");

/** Standing instructions are free text, capped so they always fit the Case they are read into. */
export const POLICY_MAX = 2000;

/** The policy in force for a target: Everywhere's, then the Space's. Nothing set means no policy. */
export function resolvePolicy(settings: Json, target: Target = {}): Resolved<string> {
  const chain = layerChain(settings, target).filter(({ name }) => name === "everywhere" || name === "space");
  let out: Resolved<string> = { value: "", source: "default" };
  for (const { name, layer } of chain) {
    const value = layer.policy;
    if (typeof value === "string" && value !== "") out = { value, source: name };
  }
  return out;
}

export function setPolicy(settings: Json, where: Where, text: unknown): Json {
  if (where.layer !== "everywhere" && where.layer !== "space") {
    throw new Error("the standing instructions are set Everywhere or per Space");
  }
  if (where.layer === "space" && (typeof where.space !== "string" || !where.space)) {
    throw new Error("a space layer needs a space id");
  }
  const value = text === null || text === undefined ? "" : String(text);
  if (value.length > POLICY_MAX) throw new Error(`the standing instructions are at most ${POLICY_MAX} characters`);
  const layer = { ...layerObject(settings, where) };
  if (value === "") delete layer.policy;
  else layer.policy = value;
  return pruneEmpty(setLayer(settings, where, layer));
}

export type Where = {
  layer: Exclude<LayerName, "default">;
  machine?: string | null;
  space?: string | null;
};

export function layerObject(settings: Json, where: Where): Json {
  if (where.layer === "everywhere") return object(settings.everywhere);
  if (where.layer === "machine") return object(object(settings.machines)[machineKey(settings, where.machine)]);
  return spaceLayer(settings, where.space);
}

/** The path to one layer's object, creating nothing: writes build it with `setLayer`. */
function setLayer(settings: Json, where: Where, layer: Json): Json {
  const next = { ...settings };
  if (where.layer === "everywhere") return { ...next, everywhere: layer };
  if (where.layer === "machine") {
    return { ...next, machines: { ...object(settings.machines), [machineKey(settings, where.machine)]: layer } };
  }
  if (typeof where.space !== "string" || !where.space) throw new Error("a space layer needs a space id");
  return { ...next, spaces: { ...object(settings.spaces), [where.space]: layer } };
}

/**
 * Drop the objects a cleared key leaves empty, so an override that is gone reads as inherited.
 * A Space layer's `projects` is not a layer any more: the next write takes it out.
 */
function pruneEmpty(settings: Json): Json {
  const out = { ...settings };
  for (const key of ["everywhere", "machines", "spaces"] as const) {
    const group = object(out[key]);
    const kept: Json = {};
    for (const [id, value] of Object.entries(group)) {
      // A layer's own scalar field (the standing instructions) is not a section: there is nothing
      // inside it to prune, and reading it as an empty object would drop it.
      if (value !== null && typeof value !== "object") { kept[id] = value; continue; }
      const layer = object(value);
      const next: Json = {};
      for (const [section, part] of Object.entries(layer)) {
        if (section === "projects") continue;
        const container = object(part);
        if (Object.keys(container).length) next[section] = container;
        else if (part !== null && typeof part !== "object") next[section] = part;
      }
      if (Object.keys(next).length) kept[id] = next;
    }
    if (Object.keys(kept).length) out[key] = kept;
    else delete out[key];
  }
  return out;
}

/** Set or clear one key of one section at one layer. value null/undefined/"" deletes the key, so
 * the field inherits again: "" is no value, not an override of nothing. `known` names the keys the
 * section still has; anything else in it is dropped, so a key that was removed from Collie does
 * not linger in the file for ever. */
function setSectionKey(settings: Json, where: Where, section: string, key: string, value: unknown, known?: readonly string[]): Json {
  const layer = { ...layerObject(settings, where) };
  const part = { ...object(layer[section]) };
  if (value === null || value === undefined || value === "") delete part[key];
  else part[key] = value;
  for (const existing of Object.keys(part)) {
    if (known && !known.includes(existing)) delete part[existing];
  }
  if (Object.keys(part).length) layer[section] = part;
  else delete layer[section];
  return pruneEmpty(setLayer(settings, where, layer));
}

/** Set or clear one task-store key at one layer. */
export function setTaskStoreKey(settings: Json, where: Where, key: TaskStoreKey, value: unknown): Json {
  if (!TASK_STORE_KEYS.includes(key)) throw new Error(`unknown task setting: ${key}`);
  return setSectionKey(settings, where, "tasks", key, value, TASK_STORE_KEYS);
}

/** Set or clear one notification key at one layer. */
export function setNotifyKey(settings: Json, where: Where, key: NotifyKey, value: unknown): Json {
  if (!NOTIFY_KEYS.includes(key)) throw new Error(`unknown notify setting: ${key}`);
  return setSectionKey(settings, where, "notify", key, value, NOTIFY_KEYS);
}

/** Set or clear one machine row: Everywhere's `machine`, or one machine's own. A Space never
 * carries machine rows, and the adapter reads exactly these two layers. */
export function setMachineKey(settings: Json, where: Where, key: MachineKey, value: unknown): Json {
  if (where.layer !== "everywhere" && where.layer !== "machine") {
    throw new Error("a machine setting is set Everywhere or per machine");
  }
  if (!MACHINE_KEYS.includes(key)) throw new Error(`unknown machine setting: ${key}`);
  return setSectionKey(settings, where, "machine", key, value, MACHINE_KEYS);
}

/** Set or clear one role's runner fields at one layer. A null value deletes that field. */
export function setRoleRunner(settings: Json, where: Where, role: string, patch: Json): Json {
  const layer = { ...layerObject(settings, where) };
  const roles = { ...object(layer.roles) };
  const runner = { ...object(roles[role]) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined || value === "") delete runner[key];
    else runner[key] = value;
  }
  if (Object.keys(runner).length) roles[role] = runner;
  else delete roles[role];
  if (Object.keys(roles).length) layer.roles = roles;
  else delete layer.roles;
  return pruneEmpty(setLayer(settings, where, layer));
}

/** The Coordinator runner's fields, checked and shaped the one way they are ever written: `cli`
 * is one of the two CLIs, `effort` one of the levels, `fast` is a boolean, a model that is only
 * spaces becomes the CLI's own default, and an empty value stays empty so the field is deleted. */
export function normalizeCoordinatorRunner(patch: Json): Json {
  const out: Json = {};
  for (const [key, item] of Object.entries(patch)) {
    if (item === null || item === undefined || item === "") {
      out[key] = null;
      continue;
    }
    if (key === "cli" && !["claude", "codex"].includes(item)) throw new Error("CLI must be claude or codex");
    if (key === "effort" && !["none", "minimal", "lowest", "low", "medium", "high", "xhigh", "max", "ultra"].includes(item)) {
      throw new Error("invalid effort");
    }
    if (key === "model") out.model = String(item).trim() || "default";
    else if (key === "fast") out.fast = Boolean(item);
    else out[key] = item;
  }
  return out;
}

/** Set or clear the Coordinator runner at one layer of coordinator.json. */
export function setCoordinatorRunner(coordinator: Json, where: Where, patch: Json): Json {
  if (where.layer !== "everywhere" && where.layer !== "space") {
    throw new Error("the Coordinator runner is set Everywhere or per Space");
  }
  if (where.layer === "space" && (typeof where.space !== "string" || !where.space)) {
    throw new Error("a space layer needs a space id");
  }
  const next = { ...coordinator };
  if (where.layer === "everywhere") {
    const everywhere = { ...object(next.everywhere) };
    const runner = { ...object(everywhere.coordinator) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === undefined || value === "") delete runner[key];
      else runner[key] = value;
    }
    if (Object.keys(runner).length) everywhere.coordinator = runner;
    else delete everywhere.coordinator;
    if (Object.keys(everywhere).length) next.everywhere = everywhere;
    else delete next.everywhere;
    return next;
  }
  const spaces = { ...object(next.spaces) };
  const own = { ...object(spaces[where.space!]) };
  const runner = { ...object(own.coordinator) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined || value === "") delete runner[key];
    else runner[key] = value;
  }
  if (Object.keys(runner).length) own.coordinator = runner;
  else delete own.coordinator;
  if (Object.keys(own).length) spaces[where.space!] = own;
  else delete spaces[where.space!];
  if (Object.keys(spaces).length) next.spaces = spaces;
  else delete next.spaces;
  return next;
}

/** A copy the window pushed here holds another machine's truth: writes belong on that machine. */
export function isPushedCopy(settings: Json): boolean {
  return Boolean(settings.pushed_from);
}

/** Every Space id the file knows. */
export function knownSpaces(settings: Json): string[] {
  return Object.keys(object(settings.spaces));
}
