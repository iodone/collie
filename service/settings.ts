/**
 * The one settings resolver.
 *
 * Layer order, least specific first:
 *   everywhere → machines[here] → spaces[spaceId] → spaces[spaceId].projects[projectId]
 *
 * A layer is found by exact id only. A Space or Project that is not named by id contributes
 * nothing: there is no folder fallback, so two Spaces on one folder never borrow each other's
 * values.
 *
 * Task-store settings (max_running, worktrees, base, branch, archive_after, start_notes,
 * finish_notes) resolve through all four layers. Collaboration settings (role runners) stop at
 * the Space layer: a Project is an execution domain and does not decide who runs what.
 */

type Json = Record<string, any>;

export type LayerName = "default" | "everywhere" | "machine" | "space" | "project";

export const TASK_STORE_KEYS = [
  "max_running",
  "worktrees",
  "base",
  "branch",
  "archive_after",
  "start_notes",
  "finish_notes",
] as const;
export type TaskStoreKey = (typeof TASK_STORE_KEYS)[number];

/** The adapter's own defaults: what a Task gets when no layer sets a key. */
export const TASK_STORE_DEFAULTS: Record<TaskStoreKey, unknown> = {
  max_running: 10,
  worktrees: true,
  base: "",
  branch: "",
  archive_after: 7,
  start_notes: "",
  finish_notes: "",
};

export const RUNNER_KEYS = ["agent", "cli", "model", "effort", "fast", "perm", "argv"] as const;

export type Target = {
  /** The machine whose layer applies; defaults to the file's own "here" (else "local"). */
  machine?: string | null;
  space?: string | null;
  project?: string | null;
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

function projectLayer(settings: Json, space?: string | null, project?: string | null): Json {
  if (typeof project !== "string" || !project) return {};
  return object(object(spaceLayer(settings, space).projects)[project]);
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
  const project = projectLayer(settings, target.space, target.project);
  if (Object.keys(project).length) chain.push({ name: "project", layer: project });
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

/** Task-store settings for one space/project pair, each with the layer it came from. */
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
 * (a tick over many stores): one already-resolved entry per space and per space/project, picked
 * by exact id. A single-target command passes the plain values instead.
 */
export function taskStoreForProcess(
  settings: Json,
  spaces: { id: string; projects?: string[] }[],
  machine?: string | null,
): Json {
  const target = (space?: string, project?: string) => ({ space, project, machine: machine ?? null });
  const out: Json = {
    everywhere: Object.fromEntries(TASK_STORE_KEYS.map((key) => [key, resolveTaskStore(settings, target())[key].value])),
    spaces: {},
  };
  for (const { id, projects } of spaces) {
    out.spaces[id] = taskStoreValues(settings, target(id));
    for (const project of projects ?? []) out.spaces[`${id}/${project}`] = taskStoreValues(settings, target(id, project));
  }
  return out;
}

/** Role runners live in the Space: everywhere → machine → space, never a Project. */
export function resolveRoleRunner(settings: Json, target: Target, role: string): Resolved<Json> {
  const chain = layerChain({ ...settings, spaces: pruneProjects(settings, target.space) }, target);
  let out: Resolved<Json> = { value: {}, source: "default" };
  for (const { name, layer } of chain) {
    const runner = object(object(layer.roles)[role]);
    if (Object.keys(runner).length) out = { value: { ...out.value, ...runner }, source: name };
  }
  return out;
}

function pruneProjects(settings: Json, space?: string | null): Json {
  const spaces = object(settings.spaces);
  if (typeof space !== "string" || !space || !spaces[space]) return spaces;
  const own = { ...object(spaces[space]) };
  delete own.projects;
  return { ...spaces, [space]: own };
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

export type Where = {
  layer: Exclude<LayerName, "default">;
  machine?: string | null;
  space?: string | null;
  project?: string | null;
};

export function layerObject(settings: Json, where: Where): Json {
  if (where.layer === "everywhere") return object(settings.everywhere);
  if (where.layer === "machine") return object(object(settings.machines)[machineKey(settings, where.machine)]);
  if (where.layer === "space") return spaceLayer(settings, where.space);
  return projectLayer(settings, where.space, where.project);
}

/** The path to one layer's object, creating nothing: writes build it with `withLayer`. */
function setLayer(settings: Json, where: Where, layer: Json): Json {
  const next = { ...settings };
  if (where.layer === "everywhere") return { ...next, everywhere: layer };
  if (where.layer === "machine") {
    return { ...next, machines: { ...object(settings.machines), [machineKey(settings, where.machine)]: layer } };
  }
  if (typeof where.space !== "string" || !where.space) throw new Error("a space or project layer needs a space id");
  const spaces = { ...object(settings.spaces) };
  if (where.layer === "space") {
    spaces[where.space] = layer;
    return { ...next, spaces };
  }
  if (typeof where.project !== "string" || !where.project) throw new Error("a project layer needs a project id");
  const own = { ...object(spaces[where.space]) };
  own.projects = { ...object(own.projects), [where.project]: layer };
  spaces[where.space] = own;
  return { ...next, spaces };
}

/** Drop the objects a cleared key leaves empty, so an override that is gone reads as inherited. */
function pruneEmpty(settings: Json): Json {
  const out = { ...settings };
  for (const key of ["everywhere", "machines", "spaces"] as const) {
    const group = object(out[key]);
    const kept: Json = {};
    for (const [id, value] of Object.entries(group)) {
      const layer = object(value);
      const next: Json = {};
      for (const [section, part] of Object.entries(layer)) {
        if (section === "projects") {
          const projects: Json = {};
          for (const [projectId, projectValue] of Object.entries(object(part))) {
            const project = object(projectValue);
            if (Object.keys(project).length) projects[projectId] = project;
          }
          if (Object.keys(projects).length) next.projects = projects;
          continue;
        }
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

/** Set or clear one task-store key at one layer. value null/undefined/"" deletes the key, so the
 * field inherits again: "" is no value, not an override of nothing. */
export function setTaskStoreKey(settings: Json, where: Where, key: TaskStoreKey, value: unknown): Json {
  if (!TASK_STORE_KEYS.includes(key)) throw new Error(`unknown task setting: ${key}`);
  const layer = { ...layerObject(settings, where) };
  const tasks = { ...object(layer.tasks) };
  if (value === null || value === undefined || value === "") delete tasks[key];
  else tasks[key] = value;
  if (Object.keys(tasks).length) layer.tasks = tasks;
  else delete layer.tasks;
  return pruneEmpty(setLayer(settings, where, layer));
}

/** Set or clear one role's runner fields at one layer. A null value deletes that field. */
export function setRoleRunner(settings: Json, where: Where, role: string, patch: Json): Json {
  if (where.layer === "project") throw new Error("role runners live in the Space, not in a Project");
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

/** Every Space id the file knows, with the Projects it names. */
export function knownSpaces(settings: Json): { id: string; projects: string[] }[] {
  return Object.entries(object(settings.spaces)).map(([id, value]) => ({
    id,
    projects: Object.keys(object(object(value).projects)),
  }));
}
