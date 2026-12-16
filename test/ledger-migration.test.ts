// A history written while the task layer's messages still said they came from `herdr-task`:
// importing it moves that namespace, and the keys derived from it, to what Collie writes now.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStateDb } from "../plugins/state/db.ts";
import { openLedger } from "../plugins/state/ledger.ts";
import { migrateLedger } from "../plugins/state/migrate.ts";
import { CollieService } from "../service/main.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();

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

  test("is imported once: a second import into the same database is refused", () => {
    const { dir, file } = scratch();
    writeFileSync(file, JSON.stringify(old()));
    const db = openStateDb(dir);
    migrateLedger(db, file);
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
    // A second import has nothing to do: the database answers for both files now.
    expect(service.stateMigrate()).toEqual({ history: 0, lists: 0, artifacts: 0, lanes: 0, passes: 0, skipped: [] });
  });
});
