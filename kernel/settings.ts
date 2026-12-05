// The person's settings, layered the way the vendored collie-task reads them: Everywhere's, then
// this machine's, then the override of the space working in the folder. Pure: the file's contents
// and the folder are passed in.

export type Json = Record<string, any>;

export const MAX_RUNNING = 10;

export const DEFAULTS: Json = {
  tasks: { max_running: MAX_RUNNING, worktrees: true, start_notes: "", finish_notes: "", archive_after: 7, base: "", branch: "" },
  automations: { enabled: true },
  driver: {},
  worker: {},
  coordinator: {},
  backup: {},
  agents: { reactions: true, feedback: true, feedback_repo: "iodone/collie" },
};

/** Ids as labels use them: "vm/sp12" -> "sp12". */
export const bare = (id: string): string => (id ? id.split("/").at(-1)! : id);

/** A role's own settings block, or none. */
export const roleProfile = (role: string, settings: Json): Json =>
  (settings?.[role] && typeof settings[role] === "object" ? settings[role] : {});

const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * (Everywhere's, this machine's, this folder's) raw settings, least specific first. The folder's
 * are those of the space working in it — the named one when several do, else the first that does.
 */
export function settingsLayers(input: { settings: Json; folder: string; space?: string }): [Json, Json, Json] {
  const { settings, folder, space } = input;
  const spaces = isObject(settings.spaces) ? settings.spaces : {};
  const mine = Object.values(spaces).filter((value) => isObject(value) && value.folder === folder);
  const named = space ? spaces[bare(space)] : undefined;
  const pick = (isObject(named) && named.folder === folder ? named : undefined) ?? mine[0];
  const machines = isObject(settings.machines) ? settings.machines : {};
  const machine = machines[settings.here || "local"];
  return [isObject(settings.everywhere) ? settings.everywhere : {}, isObject(machine) ? machine : {}, isObject(pick) ? pick : {}];
}

/** The settings for a folder's tasks: the most specific layer wins, and a null value unsets nothing. */
export function settingsFor(layers: Json[]): Json {
  const out: Json = Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, { ...value }]));
  for (const part of layers) {
    for (const [key, value] of Object.entries(part ?? {})) {
      if (isObject(value) && isObject(out[key])) {
        // A tasks layer may only set what a task setting is; anything else there is not a task setting.
        const entries = key === "tasks" ? Object.entries(value).filter(([field]) => field in out[key]) : Object.entries(value);
        for (const [field, item] of entries) if (item !== null && item !== undefined) out[key][field] = item;
      } else if (key in out && value !== null && value !== undefined) {
        out[key] = value;
      }
    }
  }
  return out;
}
