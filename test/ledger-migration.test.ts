// A history written while the task layer's messages still said they came from `herdr-task`:
// opening it moves that namespace, and the keys derived from it, to what Collie writes now.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../plugins/state/ledger.ts";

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

const file = (): string => join(mkdtempSync(join(tmpdir(), "collie-ledger-")), "ledger.json");
const saved = (path: string): { entries: { payload: Record<string, any> }[] } => JSON.parse(readFileSync(path, "utf8"));

describe("a ledger written under the old namespace", () => {
  test("is moved to the new one when it is opened, on disk as well as in memory", () => {
    const path = file();
    writeFileSync(path, JSON.stringify(old()));
    const ledger = openLedger(path);
    expect(ledger.messages[0].source).toBe("collie");
    expect(ledger.cases[0].message.source).toBe("collie");
    expect(ledger.decisions[0].key).toBe("collie:rc_1");
    // What is not that namespace stays as it was: a receipt's origin as it was written, and a
    // human's message.
    expect(ledger.receipts[0].origin).toBe("herdr-task ready");
    expect(ledger.messages[1].source).toBe("human");
    const onDisk = saved(path).entries.map((entry) => entry.payload);
    expect([onDisk[0].source, onDisk[1].message.source, onDisk[2].key]).toEqual(["collie", "collie", "collie:rc_1"]);
  });

  test("stays moved: opening it again changes nothing, and a new history is not rewritten", () => {
    const path = file();
    writeFileSync(path, JSON.stringify(old()));
    openLedger(path);
    const once = readFileSync(path, "utf8");
    const again = openLedger(path);
    expect(again.decisions[0].key).toBe("collie:rc_1");
    expect(readFileSync(path, "utf8")).toBe(once);
    // A history that says nothing old is left byte for byte.
    const fresh = file();
    const current = { version: 1, entries: [{ seq: 1, kind: "message", payload: { id: "msg_1", source: "collie", key: "rc_1" } }] };
    writeFileSync(fresh, JSON.stringify(current));
    openLedger(fresh);
    expect(readFileSync(fresh, "utf8")).toBe(JSON.stringify(current));
  });

  test("a file that is not a version 1 ledger is refused", () => {
    const path = file();
    writeFileSync(path, JSON.stringify({ version: 2, entries: [] }));
    expect(() => openLedger(path)).toThrow("invalid collie ledger");
  });
});
