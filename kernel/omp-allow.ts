// omp's allow overlay: where it lives and how it is written. Shared by task launches, revive and
// the headless Assistant so every omp process gets the same Collie-command allowance.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ompAllowConfig } from "./launch-argv.ts";

/** omp's allow overlay lives beside Collie's other data, in the app folder. */
export function ompConfigPath(env: Record<string, string | undefined>): string {
  return join(env.HERDR_APP_HOME ?? join(env.HOME ?? "", ".config", "herdr-app"), "data", "omp-allow.yml");
}

/** Writes omp's allow overlay when it is missing or changed; returns its path. */
export function ensureOmpAllow(path: string, browserPath?: string | null): string {
  const text = ompAllowConfig(browserPath);
  let current: string | null = null;
  try { current = readFileSync(path, "utf8"); } catch { /* missing */ }
  if (current !== text) {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, text);
    renameSync(temporary, path);
  }
  return path;
}
