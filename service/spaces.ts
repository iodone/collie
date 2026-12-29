import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

type Json = Record<string, any>;

export type SpaceEntry = { id: string; name: string | null; folder: string };
export type SpaceRegistry = Map<string, SpaceEntry>;

const ID = /^[a-z0-9][a-z0-9_-]{1,63}$/;

/**
 * The Spaces Collie may act in, from Collie's own `workspaces.json` — a mirror of Herdr's Spaces
 * (id, name, folder) and nothing else. A Space is its id: several Spaces may share one folder,
 * and nothing infers a Space from a folder. An explicit option stands in for the file. An
 * unreadable or empty registry is not an error here: every lookup then says so.
 */
export function loadSpaceRegistry(configDir: string, overlay?: Record<string, Json>): SpaceRegistry {
  const registry: SpaceRegistry = new Map();
  let source: Json = {};
  if (overlay) source = overlay;
  else {
    const path = join(configDir, "workspaces.json");
    if (existsSync(path)) {
      try { source = JSON.parse(readFileSync(path, "utf8")) ?? {}; } catch { source = {}; }
    }
  }
  for (const [id, value] of Object.entries(source)) {
    if (!ID.test(id) || !value || typeof value !== "object") continue;
    const folder = typeof value.folder === "string" && value.folder ? value.folder : null;
    if (!folder) continue;
    registry.set(id, { id, name: typeof value.name === "string" && value.name ? value.name : null, folder });
  }
  return registry;
}

export function spaceList(registry: SpaceRegistry): SpaceEntry[] {
  return [...registry.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Herdr's Spaces as the core API reports them, or null when it cannot be reached. */
export async function herdrSpaces(): Promise<Json[] | null> {
  return await new Promise((resolve) => {
    const child = spawn("hc", ["connect"], { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: Json[] | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => { child.kill("SIGKILL"); finish(null); }, 5_000);
    timer.unref?.();
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", () => finish(null));
    child.on("close", () => {
      try {
        const line = out.trim().split("\n").filter(Boolean).pop() ?? "";
        const spaces = JSON.parse(line)?.result?.value?.spaces;
        finish(Array.isArray(spaces) ? spaces : null);
      } catch { finish(null); }
    });
    child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "doc.get", params: { name: "herdr-app" } })}\n`);
  });
}

/** Refresh Collie's own workspaces.json from Herdr's API. Returns whether it changed. */
export function writeSpaces(configDir: string, list: Json[]): boolean {
  const path = join(configDir, "workspaces.json");
  let current: Json = {};
  if (existsSync(path)) {
    try { current = JSON.parse(readFileSync(path, "utf8")) ?? {}; } catch { current = {}; }
  }
  const next: Json = {};
  for (const space of list) {
    if (typeof space?.id !== "string" || typeof space?.folder !== "string" || !space.folder) continue;
    next[space.id] = { name: typeof space.name === "string" ? space.name : null, folder: space.folder };
  }
  if (JSON.stringify(next) === JSON.stringify(current)) return false;
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  return true;
}
