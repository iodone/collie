import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Json = Record<string, any>;

export type SpaceEntry = { id: string; name: string | null; folder: string; projects: Record<string, string> };
export type SpaceRegistry = Map<string, SpaceEntry>;

const ID = /^[a-z0-9][a-z0-9_-]{1,63}$/;

/**
 * Every Space Collie may act in. A Space is its id: several Spaces may share one folder, and
 * nothing here infers a Space from a folder. Herdr's own list (`spaces.json`, exported by a mod
 * that can see `spaces()`) is the base; `workspaces.json` overlays per-space project folders.
 */
export function loadSpaceRegistry(configDir: string, overlay?: Record<string, Json>): SpaceRegistry {
  const registry: SpaceRegistry = new Map();
  const sources: Array<[string, Json]> = [];
  for (const file of ["spaces.json", "workspaces.json"]) {
    const path = join(configDir, file);
    if (!existsSync(path)) continue;
    try { sources.push([file, JSON.parse(readFileSync(path, "utf8"))]); } catch { /* a broken file is not a Space */ }
  }
  if (overlay) sources.push(["options", overlay]);
  for (const [, parsed] of sources) {
    for (const [id, value] of Object.entries(parsed ?? {})) {
      if (!ID.test(id) || !value || typeof value !== "object") continue;
      const folder = typeof value.folder === "string" && value.folder ? value.folder : null;
      if (!folder) continue;
      const previous = registry.get(id);
      const projects: Record<string, string> = { ...(previous?.projects ?? {}) };
      for (const [project, target] of Object.entries(value.projects ?? {})) {
        if (ID.test(project) && typeof target === "string" && target) projects[project] = target;
      }
      registry.set(id, {
        id,
        name: typeof value.name === "string" && value.name ? value.name : previous?.name ?? null,
        folder,
        projects,
      });
    }
  }
  return registry;
}

/** Which Spaces claim a project, by configuration or by folder name. Empty means nobody does. */
export function spacesForProject(registry: SpaceRegistry, project: string): string[] {
  if (!ID.test(project)) return [];
  const out = new Set<string>();
  for (const entry of registry.values()) {
    if (entry.projects[project]) out.add(entry.id);
    else if (entry.folder.split("/").filter(Boolean).pop() === project) out.add(entry.id);
  }
  return [...out];
}

export function spaceList(registry: SpaceRegistry): SpaceEntry[] {
  return [...registry.values()].sort((a, b) => a.id.localeCompare(b.id));
}
