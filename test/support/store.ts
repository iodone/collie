// A task list as a test wants it. The store resolves a folder's own fields; everything else is
// the caller's.

import { join } from "node:path";
import { openStateDb } from "../../plugins/state/db.ts";
import { locate, openStore, storeRoot, type Json, type StoreRoot } from "../../plugins/task/store.ts";

/** A store root over a scratch database in `dir`. */
export function scratchRoot(dir: string, tasksDir = join(dir, "tasks")): StoreRoot {
  return storeRoot(tasksDir, openStateDb(dir));
}

/** Seeds one list: the caller's fields, on the folder the store resolves. */
export function seedList(root: StoreRoot, folder: string, data: Json): void {
  const store = openStore(root, locate(root, folder));
  Object.assign(store.data, data, { folder: store.loc.folder, kind: store.loc.kind, name: store.loc.name });
  store.dirty = true;
  store.close(true);
}
