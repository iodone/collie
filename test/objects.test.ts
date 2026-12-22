// What a Task is about: two columns on its own row. The gate that stops a second Task spawning
// beside the first reads them.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStateDb } from "../plugins/state/db.ts";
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

});

function scratch(dir: string) {
  return storeRoot(join(dir, "tasks"), openStateDb(join(dir, "state")));
}
