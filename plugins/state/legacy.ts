// What Collie kept as files before the database. Nothing reads them any more: a machine that still
// has them has not been brought over, and its database starts empty. IO only.

import { existsSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { artifactsStore } from "../artifacts/store.ts";

/** The pass state an older Collie kept as dotfiles in the task store, and the one beside it. */
const PASS_FILES = [
  ".assistant-settings.json", ".reactions.json", ".autopilot.json", ".feedback.json", ".newslog.json",
  ".machines.json", ".reach.json", ".seen.json", ".held.json", ".news.json", ".retries.json", ".home.json",
  "cli-check.json",
];

/** Removes what an older Collie kept as files and returns the paths it removed. The database is
 *  the only place state lives now; a file from before it is not migrated, it goes. */
export function removeLegacy(stateDir: string, taskStoreDir?: string): string[] {
  const removed: string[] = [];
  const drop = (path: string): void => {
    try { rmSync(path, { force: true, recursive: true }); removed.push(path); } catch { /* not there */ }
  };
  const files = (dir: string, keep: (name: string) => boolean): void => {
    try {
      for (const name of readdirSync(dir)) {
        if (keep(name)) drop(join(dir, name));
        else if (name.endsWith(".pre-sqlite")) drop(join(dir, name));
      }
    } catch { /* a directory that is not there holds nothing */ }
  };
  // The state directory's own: the ledger, the queue, the lanes, the object index, and the
  // directories the passes used to keep their state in.
  for (const name of ["ledger.json", "queue.json", "ingress.json", "task-objects.json", "outcomes", "fyi", "poll-state", "notifications", "briefs"]) {
    if (existsSync(join(stateDir, name))) drop(join(stateDir, name));
  }
  files(stateDir, () => false);
  // The task store: every list was a file, and every pass a dotfile beside them.
  const home = process.env.HOME || homedir();
  const store = taskStoreDir ?? join(home, ".local", "share", "collie", "tasks");
  files(store, (name) => name.endsWith(".json") && !name.startsWith("."));
  for (const name of PASS_FILES) if (existsSync(join(store, name))) drop(join(store, name));
  // The artifacts home: one file per folder's list.
  files(artifactsStore(process.env, home), (name) => name.endsWith(".json"));
  return removed;
}
