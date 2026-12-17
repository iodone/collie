// The door a mod uses to reach the service (lib/collie-client.js, copied into each mod): it runs
// the installed `collie` with `inbox`, `receipts` or `api`, reads one line of JSON from stdout, and
// reads a refusal as the service's own words on stderr. This is that contract.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server } from "node:net";
import { CollieService } from "../service/main.ts";
import { serveApi } from "./support/api.ts";

const REPO = resolve(import.meta.dir, "..");
const state = mkdtempSync(join(tmpdir(), "collie-modclient-"));
let apiUrl = "";
let server: Server;

beforeAll(async () => {
  const ruleset = await Bun.file(join(REPO, "protocol/fixtures/ruleset.json")).json();
  const service = new CollieService({ stateDir: state, ruleset, configDir: join(state, "config"), workspaces: {} });
  ({ base: apiUrl, server } = await serveApi(service));
});

afterAll(() => {
  server?.close();
  rmSync(state, { recursive: true, force: true });
});

async function collie(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([process.execPath, join(REPO, "bin", "collie"), ...args], {
    env: { ...process.env, COLLIE_STATE_DIR: state, COLLIE_API_URL: apiUrl }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { code, out, err };
}

describe("the mod client's door", () => {
  test("inbox and receipts answer with one line of JSON when asked for it", async () => {
    const inbox = await collie("inbox", "--json");
    expect(inbox.code).toBe(0);
    expect(inbox.err).toBe("");
    expect(() => JSON.parse(inbox.out)).not.toThrow();
    expect(inbox.out.endsWith("\n")).toBe(true);

    const receipts = await collie("receipts", "--task", "FOLD-1", "--json");
    expect(receipts.code).toBe(0);
    expect(JSON.parse(receipts.out).receipts).toEqual([]);
  });

  test("without --json the same answers are words", async () => {
    const inbox = await collie("inbox");
    expect(inbox.code).toBe(0);
    expect(inbox.out).toBe("Nothing is waiting.\n");
    const receipts = await collie("receipts", "--task", "FOLD-1");
    expect(receipts.code).toBe(0);
    expect(receipts.out).toBe("No receipts.\n");
  });

  test("api GET reaches a route, and the query goes with it", async () => {
    const health = await collie("api", "GET", "/health");
    expect(health.code).toBe(0);
    expect(JSON.parse(health.out)).toMatchObject({ ok: true, service: "collie" });
    const ticket = await collie("api", "GET", "/ticket/show?decision=nope");
    // The service's own refusal, as the client reads it: `error: …` on stderr, a non-zero exit.
    expect(ticket.code).not.toBe(0);
    expect(ticket.err.startsWith("error: ")).toBe(true);
  });

  test("api POST sends its body, and a refusal is the service's words", async () => {
    const refused = await collie("api", "POST", "/reply", "--body", JSON.stringify({ decision_id: "nope" }));
    expect(refused.code).not.toBe(0);
    expect(refused.err.startsWith("error: ")).toBe(true);
    expect(refused.out).toBe("");
  });

  test("api refuses what is not a GET or a POST on a route", async () => {
    const method = await collie("api", "PUT", "/health");
    expect(method.code).toBe(2);
    expect(method.err).toContain("api takes GET or POST");
    const route = await collie("api", "GET", "health");
    expect(route.code).toBe(2);
    expect(route.err).toContain("api needs a route that starts with /");
    const body = await collie("api", "POST", "/reply", "--body", "{not json");
    expect(body.code).toBe(2);
    expect(body.err).toContain("--body is not JSON");
  });
});
