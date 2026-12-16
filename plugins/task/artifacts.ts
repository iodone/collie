// A folder's published artifacts, as collie-artifact lists them. IO only.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { slugOf, type Json, type StoreRoot } from "./store.ts";

/** Where artifacts live: the caller's directory, else this environment's, else the default. */
export const artifactsDir = (dir?: string): string => dir ?? process.env.COLLIE_ARTIFACTS_HOME ?? join(homedir(), ".local", "share", "collie", "artifacts");

/** This folder's artifacts, newest first. */
export function artifactsOf(root: StoreRoot, folder: string, dir?: string): Json[] {
  const slug = slugOf(root, folder);
  for (const name of [slug, `${slug}-${createHash("sha1").update(folder).digest("hex").slice(0, 6)}`]) {
    let data: Json;
    try { data = JSON.parse(readFileSync(join(artifactsDir(dir), `${name}.json`), "utf8")); }
    catch { continue; }
    if (data?.folder === null || data?.folder === undefined || data.folder === folder) return data?.artifacts ?? [];
  }
  return [];
}
