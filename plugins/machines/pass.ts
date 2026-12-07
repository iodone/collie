// The scheduler's machines round: the reach map is refreshed every REACH_EVERY_MS, in the
// background, one check at a time — a round never waits on another machine. Syncing the tools
// on the machines that need it stays the vendored scheduler's until the bundle it installs is
// not Python.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tryLock, type StoreRoot } from "../task/store.ts";
import { probe, REACH_EVERY_MS, type Sh } from "./reach.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";

/** Refreshes the reach map when it is older than REACH_EVERY_MS; returns whether it started. */
export function machinesPass(input: { root: StoreRoot; now: number; run: RuntimeRunner; home?: string; sh?: Sh }): boolean {
  let at = 0;
  try {
    at = JSON.parse(readFileSync(join(input.root.dir, ".reach.json"), "utf8")).at ?? 0;
  } catch { at = 0; }
  if (input.now - at < REACH_EVERY_MS) return false;
  const release = tryLock(join(input.root.dir, ".reach.json")); // one check at a time
  if (!release) return false;
  void probe({ root: input.root, run: input.run, now: input.now, ...(input.home ? { home: input.home } : {}), ...(input.sh ? { sh: input.sh } : {}) })
    .catch(() => null)
    .finally(release);
  return true;
}
