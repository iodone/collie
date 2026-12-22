// The scheduler's machines round: which machines need the tools synced (the kernel decides), the
// sync itself started in the background, and the reach map refreshed every REACH_EVERY_MS, one
// check at a time — a round never waits on another machine.


import {homedir} from "node:os";

import {syncDue, type Json} from "../../kernel/machines.ts";
import type {StoreRoot} from "../task/store.ts";
import {readPassState, withPassState} from "../state/pass-state.ts";
import {tryClaim} from "../state/claim.ts";
import {connectedMachines, sync, versionHere, type Remote} from "./sync.ts";
import {probe, REACH_EVERY_MS, type Sh} from "./reach.ts";
import type {RuntimeRunner} from "../runtime/runner.ts";

/** Files changed here: wait until they stay put this long. */
export const SYNC_DEBOUNCE_MS = 30_000;
/** A machine whose sync did not make it current: tried again after this. */
export const SYNC_RETRY_MS = 10 * 60_000;

export type MachinesPass = {
  root: StoreRoot; now: number; run: RuntimeRunner; home?: string; sh?: Sh; report?: Json; remote?: Remote;
};

/** One round's sync decision: the machines that need it are synced in the background (one sync at
 *  a time), and named in the round's report. */
export async function syncRound(input: MachinesPass): Promise<string[]> {
  const home = input.home ?? homedir();
  const machines = await connectedMachines(input.run);
  if (!machines.length) return [];
  const version = versionHere(home);
  let due: string[] = [];
  await withPassState(input.root.db, "machines", (state, touch) => {
    const next = syncDue(state, { machines, version, now: input.now, debounce: SYNC_DEBOUNCE_MS, retry: SYNC_RETRY_MS });
    due = next.due;
    Object.assign(state, next.state);
    touch();
  });
  if (!due.length) return [];
  if (input.report) input.report.synced = [...(input.report.synced ?? []), ...due];
  const release = tryClaim(input.root.db, "a machines sync"); // one sync at a time
  if (!release) return due;
  void sync({ root: input.root, home, run: input.run, now: input.now, names: due, ...(input.remote ? { remote: input.remote } : {}) })
    .catch(() => null)
    .finally(release);
  return due;
}

/** Refreshes the reach map when it is older than REACH_EVERY_MS; returns whether it started. */
export function machinesPass(input: MachinesPass): boolean {
  void syncRound(input).catch(() => null);
  const at = readPassState(input.root.db, "reach").at ?? 0;
  if (input.now - at < REACH_EVERY_MS) return false;
  const release = tryClaim(input.root.db, "the reach pass's state"); // one check at a time
  if (!release) return false;
  void probe({ root: input.root, run: input.run, now: input.now, ...(input.home ? { home: input.home } : {}), ...(input.sh ? { sh: input.sh } : {}) })
    .catch(() => null)
    .finally(release);
  return true;
}
