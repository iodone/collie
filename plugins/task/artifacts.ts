// A folder's published artifacts, as collie-artifact lists them. IO only.

import { homedir } from "node:os";
import { artifactsStore, folderArtifacts } from "../artifacts/store.ts";
import type { Json, StoreRoot } from "./store.ts";

/** Where artifacts live: the caller's directory, else this environment's, else the default. */
export const artifactsDir = (dir?: string): string => dir ?? artifactsStore(process.env, process.env.HOME || homedir());

/** This folder's artifacts, newest first. */
export function artifactsOf(root: StoreRoot, folder: string, dir?: string): Json[] {
  return folderArtifacts(root.db, artifactsDir(dir), folder);
}
