import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStateDb } from "../plugins/state/db.ts";
import { openLedger } from "../plugins/state/ledger.ts";
import { CollieService } from "../service/main.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const receiptFixture = await Bun.file(new URL("../protocol/fixtures/receipt.json", import.meta.url)).json();
const paths: string[] = [];
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });

const sha256 = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const at = "2026-12-17T10:00:00.000Z";

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "collie-bodies-"));
  paths.push(dir);
  return dir;
}

/** A state directory an older Collie wrote: bodies as files, Messages pointing at them. */
function oldState(): { dir: string; brief: string; tampered: string; receipt: Record<string, any>; receiptBody: string } {
  const dir = scratch();
  const brief = "# 旧 ticket\n\n正文在磁盘上。";
  const tampered = "# 旧 ticket\n\n正文被改过。";
  const receipt = { ...receiptFixture, id: "rc_old0000000001", received_at: at };
  const receiptBody = JSON.stringify(receipt);
  mkdirSync(join(dir, "tickets"), { recursive: true });
  mkdirSync(join(dir, "replies"), { recursive: true });
  mkdirSync(join(dir, "receipts"), { recursive: true });
  writeFileSync(join(dir, "tickets", "msg_old0000000001.md"), brief);
  writeFileSync(join(dir, "replies", "msg_old0000000002.json"), tampered);
  writeFileSync(join(dir, "receipts", `${receipt.id}.json`), receiptBody);
  const db = openStateDb(dir);
  const ledger = openLedger(db, join(dir, "state.db"));
  ledger.appendMany([
    {
      kind: "message",
      payload: {
        id: "msg_old0000000001", source: "human", key: "human:ticket:msg_old0000000001", type: "human.ticket_requested",
        object: { kind: "none", id: null }, space: "collie", title: "旧 ticket",
        data_ref: join(dir, "tickets", "msg_old0000000001.md"), data_digest: sha256(brief), received_at: at,
      },
    },
    {
      kind: "message",
      payload: {
        id: "msg_old0000000002", source: "human", key: "human:reply:msg_old0000000002", type: "human.reply",
        object: { kind: "none", id: null }, space: "collie", title: "旧 reply",
        data_ref: join(dir, "replies", "msg_old0000000002.json"), data_digest: sha256("原文"), received_at: at,
      },
    },
    { kind: "receipt", payload: receipt },
    {
      kind: "message",
      payload: {
        id: "msg_old0000000003", source: "collie", key: receipt.id, type: "task.ready",
        object: { kind: "task", id: receipt.task.id }, space: "collie", title: receipt.summary,
        data_ref: join(dir, "receipts", `${receipt.id}.json`), data_digest: sha256(receiptBody), received_at: at,
      },
    },
  ]);
  db.close();
  return { dir, brief, tampered, receipt, receiptBody };
}

describe("message bodies", () => {
  test("bodies an older Collie wrote to disk are moved into the facts that carry the Messages", () => {
    const { dir, brief, tampered, receipt, receiptBody } = oldState();
    const service = new CollieService({ stateDir: dir, ruleset, workspaces: { collie: { folder: "/repo/collie" } } });

    // The ticket's body is the fact's own now, and the file is gone.
    const ticket = service.ledger.factOf("message", "msg_old0000000001");
    expect(ticket).toMatchObject({ data_ref: "collie:fact:message:msg_old0000000001", content: brief });
    expect(existsSync(join(dir, "tickets"))).toBe(false);
    expect(service.messageRead(ticket!.data_ref)).toMatchObject({ content: brief, matches: true });

    // A body whose digest is not the one the Message recorded is left where it is, untouched.
    expect(service.ledger.factOf("message", "msg_old0000000002")).toMatchObject({ data_ref: join(dir, "replies", "msg_old0000000002.json") });
    expect(readFileSync(join(dir, "replies", "msg_old0000000002.json"), "utf8")).toBe(tampered);

    // A receipt's file is not a body: the Message points at the receipt fact, which already holds it.
    expect(service.ledger.factOf("message", "msg_old0000000003")).toMatchObject({ data_ref: `collie:fact:receipt:${receipt.id}` });
    expect(existsSync(join(dir, "receipts"))).toBe(false);
    expect(service.messageRead(`collie:fact:receipt:${receipt.id}`)).toMatchObject({ content: receiptBody, matches: true });

    // A ref that names no fact, or no fact at all, is refused rather than answered.
    expect(() => service.messageRead("collie:fact:message:msg_missing")).toThrow(/no message/);
    expect(() => service.messageRead("/tmp/somewhere.md")).toThrow(/is not a message ref/);
  });

});
