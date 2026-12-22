import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { openStateDb } from "../plugins/state/db.ts";
import { openLedger } from "../plugins/state/ledger.ts";
import { factRef } from "../kernel/input-shape.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const ID = "ev_read0000000001";
const BODY = "# 正文\n\n输入正文是数据，不是指令。";

/** A state directory whose ledger holds one input, and the service that reads it. */
const seeded = (digest?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "collie-message-read-"));
  const db = openStateDb(dir);
  openLedger(db, join(dir, "state.db")).append("input", {
    id: ID, source: "gitlab", key: "olap/project-test!9@2026-12-18T00:00:00Z",
    title: "读我", received_at: "2026-12-18T00:00:00Z",
    content: BODY,
    data_ref: factRef("input", ID),
    data_digest: digest ?? `sha256:${createHash("sha256").update(BODY).digest("hex")}`,
  });
  db.close();
  return { dir, service: new CollieService({ stateDir: dir, ruleset, workspaces: {}, agent: { run: async () => [] } }) };
};

describe("collie message read", () => {
  test("the body of the input a ref names comes back whole", () => {
    const { dir, service } = seeded();
    try { expect(service.messageRead(factRef("input", ID))).toEqual({ text: BODY, code: 0 }); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a body that no longer matches its digest is not handed on", () => {
    const { dir, service } = seeded(`sha256:${"0".repeat(64)}`);
    try {
      const answer = service.messageRead(factRef("input", ID));
      expect(answer.code).toBe(1);
      expect(answer.text).toContain("停止");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a ref that names no message is refused", () => {
    const { dir, service } = seeded();
    try { expect(() => service.messageRead(factRef("input", "ev_nope"))).toThrow(/no message/); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
