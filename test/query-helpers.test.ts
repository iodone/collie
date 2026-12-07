// The two query helpers the UI calls (collie-inbox, collie-receipts) against a running service:
// they must reach it on its socket and print what it answers.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server } from "node:net";
import { CollieService } from "../service/main.ts";
import { startAnswerServer } from "../service/answer-server.ts";

const REPO = resolve(import.meta.dir, "..");
const state = mkdtempSync(join(tmpdir(), "collie-query-"));
const socket = join(state, "service.sock");
let server: Server;

beforeAll(async () => {
  // The service's fallback runs its CLI where an install puts it; here that is this checkout's.
  process.env.COLLIE_CLI = join(REPO, "bin", "collie");
  const ruleset = await Bun.file(join(REPO, "protocol/fixtures/ruleset.json")).json();
  const service = new CollieService({ stateDir: state, ruleset, configDir: join(state, "config"), workspaces: {} });
  server = startAnswerServer(service, socket);
  await new Promise((ready) => server.once("listening", ready));
});

afterAll(() => {
  delete process.env.COLLIE_CLI;
  server?.close();
  rmSync(state, { recursive: true, force: true });
});

async function helper(name: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([process.execPath, join(REPO, "bin", name), ...args], {
    env: { ...process.env, COLLIE_STATE_DIR: state }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { code, out, err };
}

describe("the UI's query helpers", () => {
  test("collie-inbox prints the service's inbox", async () => {
    const result = await helper("collie-inbox", []);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toBeTypeOf("object");
  });

  test("collie-receipts lists and shows, with and without --json", async () => {
    const listed = await helper("collie-receipts", ["list", "--json"]);
    expect(listed.err).toBe("");
    expect(JSON.parse(listed.out)).toEqual({ receipts: [] });

    const plain = await helper("collie-receipts", ["list"]);
    expect(plain.out).toBe(`${JSON.stringify({ receipts: [] }, null, 2)}\n`);

    const byTask = await helper("collie-receipts", ["list", "--task", "SHOP-4", "--json"]);
    expect(byTask.err).toBe("");
    expect(JSON.parse(byTask.out)).toEqual({ receipts: [] });
  });

  test("an unknown receipt, and a missing id, are told apart", async () => {
    const missing = await helper("collie-receipts", ["show", "nope"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("unknown receipt: nope");

    const noId = await helper("collie-receipts", ["show"]);
    expect(noId.code).toBe(2);
    expect(noId.err).toContain("usage: collie-receipts");
  });
});
