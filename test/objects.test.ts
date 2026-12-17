// What a Task is about: two columns on its own row. The gate that stops a second Task spawning
// beside the first reads them, and an older Collie's side index is imported into them.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStateDb } from "../plugins/state/db.ts";
import { migrateState } from "../plugins/state/migrate.ts";
import { loadObjects, recordObject } from "../plugins/task/objects.ts";
import { storeRoot } from "../plugins/task/store.ts";
import { seedList } from "./support/store.ts";

const list = (folder: string) => ({
  version: 1, folder, kind: "folder", name: "folder", prefix: "HAT", next: 3,
  tasks: [
    { id: 1, title: "First", prompt: "", mode: "here", state: "todo", created_at: 1, depends_on: [] },
    { id: 2, title: "Second", prompt: "", mode: "here", state: "todo", created_at: 1, depends_on: [] },
  ],
});

describe("what a Task is about", () => {
  test("is read back by the ref a person says, and a ref no list holds is left alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-objects-"));
    try {
      const root = scratch(dir);
      const folder = join(dir, "folder");
      mkdirSync(folder, { recursive: true });
      seedList(root, folder, list(folder));
      expect(loadObjects(root.db)).toEqual({});

      recordObject(root.db, "HAT-2", { kind: "mr", id: "olap/sol-datum!90" });
      expect(loadObjects(root.db)).toEqual({ "HAT-2": { kind: "mr", id: "olap/sol-datum!90" } });
      // The key a terminal carries says the same thing.
      const slug = (root.db.query("SELECT slug FROM task_lists").get() as { slug: string }).slug;
      recordObject(root.db, `${slug}#1`, { kind: "mr", id: "olap/sol-datum!88" });
      expect(loadObjects(root.db)["HAT-1"]).toEqual({ kind: "mr", id: "olap/sol-datum!88" });
      // A ref nothing holds, and one that is not a ref at all: the gate is about Tasks that exist.
      recordObject(root.db, "OTHER-9", { kind: "mr", id: "nope" });
      recordObject(root.db, "not a ref", { kind: "mr", id: "nope" });
      expect(Object.keys(loadObjects(root.db)).sort()).toEqual(["HAT-1", "HAT-2"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an older Collie's task-objects.json is imported, and kept aside", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-objects-import-"));
    try {
      const stateDir = join(dir, "state");
      const db = openStateDb(stateDir);
      const root = storeRoot(join(dir, "tasks"), db);
      const folder = join(dir, "folder");
      mkdirSync(folder, { recursive: true });
      seedList(root, folder, list(folder));
      writeFileSync(join(stateDir, "task-objects.json"), JSON.stringify({
        version: 1,
        tasks: { "HAT-1": { kind: "mr", id: "olap/x!1" }, "GONE-1": { kind: "mr", id: "olap/y!2" } },
      }));

      const imported = migrateState(db, stateDir, join(dir, "tasks"));
      // The entry that names a Task here is bound; the one that names none is not the gate's business.
      expect(imported.objects).toBe(1);
      expect(loadObjects(db)).toEqual({ "HAT-1": { kind: "mr", id: "olap/x!1" } });
      expect(existsSync(join(stateDir, "task-objects.json"))).toBe(false);
      expect(existsSync(join(stateDir, "task-objects.json.pre-sqlite"))).toBe(false);
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

function scratch(dir: string) {
  return storeRoot(join(dir, "tasks"), openStateDb(join(dir, "state")));
}
