// Reading a backup back into the database, and what a machine that still has an older Collie's
// files looks like when it starts.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dumpState, openStateDb, SCHEMA_VERSION } from "../plugins/state/db.ts";
import { loadObjects } from "../plugins/task/objects.ts";
import { openLedger } from "../plugins/state/ledger.ts";
import { importDatabase, importState } from "../plugins/state/restore.ts";
import { writeArtifacts } from "../plugins/artifacts/store.ts";
import { writePassState } from "../plugins/state/pass-state.ts";
import { storeRoot } from "../plugins/task/store.ts";
import { seedList } from "./support/store.ts";
import { CollieService } from "../service/main.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const event = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();

describe("a database an older Collie wrote", () => {
  test("is brought up to this one when it is opened, and still answers what it answered", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-schema-upgrade-"));
    try {
      const db = openStateDb(dir);
      // What an older Collie left behind: a list that keeps its automations in a column of the
      // list, tasks without the columns added since, and the version that had neither.
      const listId = Number((db.query("INSERT INTO task_lists (folder, kind, name, slug, prefix, next, rest) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING list_id")
        .get("/repo", "folder", "repo", "repo", "REPO", 1, "{}") as { list_id: number }).list_id);
      db.run("DROP TABLE automations");
      db.run("ALTER TABLE task_lists ADD COLUMN automations TEXT");
      db.run("UPDATE task_lists SET automations = ? WHERE list_id = ?", JSON.stringify([{ id: 1, title: "Nightly", prompt: "run it" }]), listId);
      db.run("ALTER TABLE tasks DROP COLUMN object_kind");
      db.run("ALTER TABLE tasks DROP COLUMN object_id");
      db.run("PRAGMA user_version = 1");
      db.close();

      const opened = openStateDb(dir);
      expect(Number((opened.query("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(SCHEMA_VERSION);
      const columns = (opened.query("SELECT name FROM pragma_table_info('tasks')").all() as { name: string }[]).map((row) => row.name);
      expect(columns).toContain("object_kind");
      expect(columns).toContain("object_id");
      expect(loadObjects(opened)).toEqual({});
      // The list's automations are rows now, and the column they were kept in is gone.
      const automations = opened.query("SELECT list_id, position, id, body FROM automations").all() as { list_id: number; position: number; id: number; body: string }[];
      expect(automations).toHaveLength(1);
      expect(automations[0]).toMatchObject({ list_id: listId, position: 0, id: 1 });
      expect(JSON.parse(automations[0].body)).toEqual({ id: 1, title: "Nightly", prompt: "run it" });
      expect((opened.query("SELECT name FROM pragma_table_info('task_lists')").all() as { name: string }[]).map((row) => row.name)).not.toContain("automations");
      opened.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("a state dump", () => {
  test("read back into an empty database, is the same dump", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-state-dump-"));
    const folder = join(dir, "folder");
    mkdirSync(folder, { recursive: true });
    const db = openStateDb(join(dir, "state"));
    seedList(storeRoot(join(dir, "tasks"), db), folder, {
      version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2,
      tasks: [{ id: 1, title: "First", prompt: "", mode: "here", state: "todo", created_at: 1, depends_on: [] }],
    });
    writeArtifacts(db, join(dir, "artifacts"), folder, "folder", [{ id: "art-1", title: "Proof", created: 1, versions: [] }]);
    writePassState(db, "news", { seen: { folder: { _init: true } }, outbox: [] });
    openLedger(db, join(dir, "state.db")).appendMany([
      { kind: "message", payload: { id: "msg_1", source: "collie", key: "rc_1", type: "task.ready" } },
      { kind: "case", payload: { id: "ca_1", message: { ref: "msg_1", key: "rc_1", source: "collie", type: "task.ready" } } },
      { kind: "decision", payload: { id: "dc_1", key: "collie:rc_1", space: "alpha" } },
      { kind: "receipt", payload: { id: "rc_1", origin: "collie ready" } },
      { kind: "message", payload: { id: "msg_2", source: "human", key: "turn_1", type: "human.reply" } },
    ]);

    const dump = dumpState(db);
    const other = openStateDb(join(dir, "other"));
    // 5 facts, 1 list, 1 task, 1 artifact, 2 keys of the news pass's state.
    expect(importState(other, dump)).toBe(10);
    // Byte for byte: the same tables, the same rows, in the same order.
    expect(JSON.stringify(dumpState(other))).toBe(JSON.stringify(dump));
  });

  test("an older dump's list automations are read as the rows they are now", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-old-dump-"));
    try {
      // What an older Collie dumped: the automations in a column of the list, and no table for them.
      const dump = {
        task_lists: [{ list_id: 1, folder: "/repo", kind: "folder", name: "repo", slug: "repo", prefix: "REPO", next: 1,
          automations: [{ id: 1, title: "Nightly" }], rest: "{}" }],
        automations: [],
      };
      const db = openStateDb(dir);
      expect(importState(db, dump)).toBe(2);
      const rows = db.query("SELECT list_id, position, id, body FROM automations").all() as { list_id: number; position: number; id: number; body: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ list_id: 1, position: 0, id: 1 });
      expect(JSON.parse(rows[0].body)).toEqual({ id: 1, title: "Nightly" });
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an older snapshot is brought up before its tables are read", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-old-snapshot-"));
    try {
      const source = openStateDb(join(dir, "source"));
      const listId = Number((source.query("INSERT INTO task_lists (folder, kind, name, slug, prefix, next, rest) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING list_id")
        .get("/repo", "folder", "repo", "repo", "REPO", 1, "{}") as { list_id: number }).list_id);
      // The shape an older Collie wrote: the automations in a column, and the version that had it.
      source.run("DROP TABLE automations");
      source.run("ALTER TABLE task_lists ADD COLUMN automations TEXT");
      source.run("UPDATE task_lists SET automations = ? WHERE list_id = ?", JSON.stringify([{ id: 2, title: "Weekly" }]), listId);
      source.run("PRAGMA user_version = 2");
      const file = join(dir, "snapshot.db");
      source.run("VACUUM INTO ?", file);
      source.close();

      const db = openStateDb(join(dir, "target"));
      expect(importDatabase(db, file)).toBeGreaterThan(0);
      const rows = db.query("SELECT list_id, position, id, body FROM automations").all() as { list_id: number; position: number; id: number; body: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ list_id: listId, position: 0, id: 2 });
      expect(JSON.parse(rows[0].body)).toEqual({ id: 2, title: "Weekly" });
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a table this Collie no longer has is not read", () => {
    const db = openStateDb(mkdtempSync(join(tmpdir(), "collie-state-import-")));
    // What an older Collie dumped and this one dropped: it is left where it is, not refused.
    expect(importState(db, { nonsense: [{ a: 1 }], pass_state: [] })).toBe(0);
  });
});

describe("a restore into a running service", () => {
  test("takes effect at once: the lanes a dump holds survive the next event", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-state-restore-"));
    const service = (stateDir: string) => new CollieService({
      stateDir, configDir: join(dir, "config"), ruleset,
      agent: { run: async () => [] }, runtime: { run: async () => "{}" },
      decide: () => ({
        decision: null,
        request: {
          kind: "question", prompt: "?", context_ref: null, task_ref: null,
          receipt_ref: null, action_ref: null, supersedes_ref: null,
        },
        message: null,
      }),
    });
    try {
      const first = service(dir);
      await first.process(event);
      const dump = first.stateDump();
      expect(dump.lanes).toHaveLength(1);

      // Another machine's service takes the dump in, then sees the same event again: a duplicate,
      // and the projection that follows must not write the lanes it loaded at boot back over it.
      const other = service(join(dir, "other"));
      other.stateImport(dump);
      expect(other.stateDump().lanes).toHaveLength(1);
      await other.handleEvent(event);
      expect(other.stateDump().lanes).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("a machine that still has an older Collie's files", () => {
  test("loses them when the service starts, and the database is what it holds", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-legacy-"));
    const store = join(dir, "tasks");
    mkdirSync(store, { recursive: true });
    mkdirSync(join(dir, "briefs"), { recursive: true });
    writeFileSync(join(dir, "ledger.json"), JSON.stringify({ version: 1, entries: [{ seq: 1, kind: "message", payload: { id: "msg_1" } }] }));
    writeFileSync(join(dir, "queue.json"), "{}");
    writeFileSync(join(dir, "ingress.json"), "{}");
    writeFileSync(join(dir, "task-objects.json"), "{}");
    writeFileSync(join(dir, "briefs", "msg_1.md"), "an old brief");
    writeFileSync(join(store, "list.json"), JSON.stringify({ folder: "/repo", tasks: [{ id: 1, title: "First" }] }));
    writeFileSync(join(store, ".news.json"), "{}");
    writeFileSync(join(store, "list.json.pre-sqlite"), "{}");

    const service = new CollieService({
      stateDir: dir, configDir: join(dir, "config"), ruleset, taskStore: { dir: store },
      agent: { run: async () => [] },
    });
    for (const path of [join(dir, "ledger.json"), join(dir, "queue.json"), join(dir, "ingress.json"), join(dir, "task-objects.json"),
      join(dir, "briefs"), join(store, "list.json"), join(store, ".news.json"), join(store, "list.json.pre-sqlite")]) {
      expect(existsSync(path)).toBe(false);
    }
    // Nothing came in: the database holds what it held, which was nothing.
    expect(service.stateDump().facts).toEqual([]);
    expect(service.stateDump().task_lists).toEqual([]);
  });
});
