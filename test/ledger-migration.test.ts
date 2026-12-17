// A history written while the task layer's messages still said they came from `herdr-task`:
// importing it moves that namespace, and the keys derived from it, to what Collie writes now.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dumpState, openStateDb, SCHEMA_VERSION } from "../plugins/state/db.ts";
import { loadObjects } from "../plugins/task/objects.ts";
import { openLedger } from "../plugins/state/ledger.ts";
import { importDatabase, importState, migrateLedger, migrateTaskLists } from "../plugins/state/migrate.ts";
import { writeArtifacts } from "../plugins/artifacts/store.ts";
import { writePassState } from "../plugins/state/pass-state.ts";
import { storeRoot } from "../plugins/task/store.ts";
import { seedList } from "./support/store.ts";
import { CollieService } from "../service/main.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const event = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();

const old = (): { version: number; entries: unknown[] } => ({
  version: 1,
  entries: [
    { seq: 1, kind: "message", payload: { id: "msg_1", source: "herdr-task", key: "rc_1", type: "task.ready" } },
    { seq: 2, kind: "case", payload: { id: "ca_1", message: { ref: "msg_1", key: "rc_1", source: "herdr-task", type: "task.ready" } } },
    { seq: 3, kind: "decision", payload: { id: "dc_1", key: "herdr-task:rc_1", space: "alpha" } },
    { seq: 4, kind: "receipt", payload: { id: "rc_1", origin: "herdr-task ready" } },
    { seq: 5, kind: "message", payload: { id: "msg_2", source: "human", key: "turn_1", type: "human.reply" } },
  ],
});

const scratch = (): { dir: string; file: string } => {
  const dir = mkdtempSync(join(tmpdir(), "collie-ledger-"));
  return { dir, file: join(dir, "ledger.json") };
};

describe("a ledger written under the old namespace", () => {
  test("is moved to the new one when it is imported", () => {
    const { dir, file } = scratch();
    writeFileSync(file, JSON.stringify(old()));
    const db = openStateDb(dir);
    expect(migrateLedger(db, file)).toBe(5);
    const ledger = openLedger(db, file);
    expect(ledger.messages[0].source).toBe("collie");
    expect(ledger.cases[0].message.source).toBe("collie");
    expect(ledger.decisions[0].key).toBe("collie:rc_1");
    // What is not that namespace stays as it was: a receipt's origin as it was written, and a
    // human's message.
    expect(ledger.receipts[0].origin).toBe("herdr-task ready");
    expect(ledger.messages[1].source).toBe("human");
  });

  test("is imported once: the file it read is kept aside, and a second import is refused", () => {
    const { dir, file } = scratch();
    writeFileSync(file, JSON.stringify(old()));
    const db = openStateDb(dir);
    migrateLedger(db, file);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.pre-sqlite`)).toBe(false);
    // Offered again, the same history is refused: this database already holds one.
    writeFileSync(file, JSON.stringify(old()));
    expect(() => migrateLedger(db, file)).toThrow("already holds a history");
  });

  test("a history that says nothing old comes in as it is", () => {
    const { dir, file } = scratch();
    const current = { version: 1, entries: [{ seq: 1, kind: "message", payload: { id: "msg_1", source: "collie", key: "rc_1" } }] };
    writeFileSync(file, JSON.stringify(current));
    const db = openStateDb(dir);
    expect(migrateLedger(db, file)).toBe(1);
    expect(openLedger(db, file).messages).toEqual([{ id: "msg_1", source: "collie", key: "rc_1" }]);
  });

  test("a list the database would keep differently is left as a file and named", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-list-digest-"));
    const store = join(dir, "tasks");
    const good = join(dir, "good");
    const odd = join(dir, "odd");
    for (const path of [store, good, odd]) mkdirSync(path, { recursive: true });
    const list = (folder: string, id: unknown) => ({
      folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2,
      tasks: [{ id, title: "First", state: "todo", created_at: 1, depends_on: [] }],
    });
    // Two lists: one id is a number, as Collie writes it; the other is the word of one, which the
    // database would keep as a number. Counts alone would not notice.
    writeFileSync(join(store, "a-good.json"), JSON.stringify(list(good, 1)));
    writeFileSync(join(store, "b-odd.json"), JSON.stringify(list(odd, "1")));
    const db = openStateDb(join(dir, "state"));

    expect(migrateTaskLists(db, store)).toEqual({ moved: 1, skipped: ["b-odd.json"] });
    expect(existsSync(join(store, "b-odd.json"))).toBe(true);
    expect(existsSync(join(store, "b-odd.json.pre-sqlite"))).toBe(false);
    expect(db.query("SELECT task_lists.folder AS folder, tasks.id AS id FROM tasks JOIN task_lists USING (list_id)").all())
      .toEqual([{ folder: good, id: 1 }]);
  });

  test("a file that is not a version 1 ledger is refused", () => {
    const { dir, file } = scratch();
    writeFileSync(file, JSON.stringify({ version: 2, entries: [] }));
    expect(() => migrateLedger(openStateDb(dir), file)).toThrow("invalid collie ledger");
  });
});

describe("a service started beside the files an older Collie kept", () => {
  test("imports its history and its task lists, and has nothing left to import after that", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-state-import-"));
    const store = join(dir, "tasks");
    const folder = join(dir, "folder");
    for (const path of [store, folder]) mkdirSync(path, { recursive: true });
    writeFileSync(join(dir, "ledger.json"), JSON.stringify(old()));
    // The list file's name is not what a list is keyed by: its folder is.
    writeFileSync(join(store, "legacy-list.json"), JSON.stringify({
      folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2,
      tasks: [{ id: 1, title: "First", state: "todo", created_at: 1, depends_on: [] }],
    }));
    // A pass's own state, in the dotfile it used to be.
    writeFileSync(join(store, ".news.json"), JSON.stringify({ seen: { folder: { _init: true } }, outbox: [] }));
    const service = new CollieService({ stateDir: dir, configDir: join(dir, "config"), ruleset, taskStore: { dir: store } });
    const dump = service.stateDump() as Record<string, Record<string, unknown>[]>;
    expect(dump.facts).toHaveLength(5);
    expect(dump.task_lists.map((list) => list.prefix)).toEqual(["FOLD"]);
    expect(dump.tasks.map((task) => task.title)).toEqual(["First"]);
    expect(dump.pass_state.map((row) => `${row.pass}/${row.key}`).sort()).toEqual(["news/outbox", "news/seen"]);
    expect(service.db.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    // A second import has nothing to do: the database answers for both files now.
    expect(service.stateMigrate()).toEqual({ history: 0, lists: 0, artifacts: 0, lanes: 0, passes: 0, notifications: 0, objects: 0, skipped: [] });
  });
});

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
    migrateLedger(db, (() => { const file = join(dir, "ledger.json"); writeFileSync(file, JSON.stringify(old())); return file; })());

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

  test("is refused when it holds a table this Collie does not have", () => {
    const db = openStateDb(mkdtempSync(join(tmpdir(), "collie-state-import-")));
    expect(() => importState(db, { nonsense: [] })).toThrow("does not have: nonsense");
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
