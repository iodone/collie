// The service's door to the secret vault: a value kept through POST /v1/secret is the one
// `collie secret` lists and `vaultSecret` reads, and nothing else in the file is disturbed.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server } from "node:net";
import { CollieService } from "../service/main.ts";
import { startAnswerServer } from "../service/answer-server.ts";
import { vaultPath, vaultSecret } from "../service/vault.ts";

const REPO = resolve(import.meta.dir, "..");
const base = mkdtempSync(join(tmpdir(), "collie-vault-"));
const fakeBin = join(base, "fake-bin");
const socket = join(base, "service.sock");
const savedHome = process.env.COLLIE_SECRETS_HOME;
let server: Server;

beforeAll(async () => {
  process.env.COLLIE_SECRETS_HOME = join(base, "secrets");
  mkdirSync(fakeBin, { recursive: true });
  const hc = join(fakeBin, "hc");
  writeFileSync(hc, `#!/bin/sh
case "$1" in
  get) printf '{"state":"live","pid":%s,"labels":{}}\\n' "$PPID" ;;
  *) exit 0 ;;
esac
`);
  chmodSync(hc, 0o755);
  const ruleset = await Bun.file(join(REPO, "protocol/fixtures/ruleset.json")).json();
  const service = new CollieService({ stateDir: join(base, "state"), ruleset, configDir: join(base, "config"), workspaces: {} });
  server = startAnswerServer(service, socket);
  await new Promise((ready) => server.once("listening", ready));
});

afterAll(() => {
  server?.close();
  if (savedHome === undefined) delete process.env.COLLIE_SECRETS_HOME;
  else process.env.COLLIE_SECRETS_HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

async function keep(body: Record<string, unknown>): Promise<{ status: number; json: any }> {
  const response = await fetch("http://localhost/v1/secret", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), unix: socket,
  } as any);
  return { status: response.status, json: await response.json() };
}

const vault = (): any => JSON.parse(readFileSync(vaultPath(), "utf8"));

describe("the service's door to the vault", () => {
  test("a value kept here is the one `collie secret` lists and vaultSecret reads", async () => {
    expect(vaultSecret("GITHUB_TOKEN")).toBeNull();
    const result = await keep({ name: "GITHUB_TOKEN", value: "ghp_example_value" });
    expect(result).toEqual({ status: 200, json: { ok: true, name: "GITHUB_TOKEN" } });

    expect(vault().version).toBe(1);
    expect(vault().secrets.GITHUB_TOKEN.value).toBe("ghp_example_value");
    expect(typeof vault().secrets.GITHUB_TOKEN.at).toBe("number");
    expect(vaultSecret("GITHUB_TOKEN")).toBe("ghp_example_value");
    expect(vaultSecret("NOT_KEPT")).toBeNull();
    expect(vaultSecret(undefined)).toBeNull();
    // Owner-only, as the CLI leaves it: the folder 0700, the file 0600.
    expect(statSync(vaultPath()).mode & 0o777).toBe(0o600);
    expect(statSync(join(base, "secrets")).mode & 0o777).toBe(0o700);

    const child = Bun.spawn([process.execPath, join(REPO, "bin", "collie-secret"), "names", "--json"], {
      stdout: "pipe", stderr: "pipe",
      env: { ...process.env as Record<string, string>, PATH: `${fakeBin}:/usr/bin:/bin`, HC_TERMINAL_ID: "t1" },
    });
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(out).toContain("GITHUB_TOKEN");
    expect(out).not.toContain("ghp_example_value");
  });

  test("it keeps every other name, the why, and keys it does not know", async () => {
    writeFileSync(vaultPath(), `${JSON.stringify({
      version: 1, note: "keep me",
      secrets: { A_TOKEN: { value: "first-value", why: "for pushes", at: 7 } },
    }, null, 2)}\n`);
    await keep({ name: "B_TOKEN", value: "second-value", why: "for pulls" });
    expect(vault()).toEqual({
      version: 1, note: "keep me",
      secrets: {
        A_TOKEN: { value: "first-value", why: "for pushes", at: 7 },
        B_TOKEN: { value: "second-value", why: "for pulls", at: expect.any(Number) },
      },
    });
    // A value set again without a why keeps the one the ask card wrote.
    await keep({ name: "A_TOKEN", value: "third-value" });
    expect(vault().secrets.A_TOKEN).toMatchObject({ value: "third-value", why: "for pushes" });
    expect(vault().secrets.B_TOKEN.value).toBe("second-value");
  });

  test("it refuses what the CLI would refuse, and leaves the file alone", async () => {
    const before = readFileSync(vaultPath(), "utf8");
    expect(await keep({ name: "1bad", value: "x" })).toMatchObject({ status: 400, json: { error: expect.stringContaining("environment variable") } });
    expect(await keep({ name: "GOOD_NAME", value: "" })).toMatchObject({ status: 400, json: { error: "a secret needs a value" } });
    expect(await keep({ name: "GOOD_NAME", value: "x", connection: "github" })).toMatchObject({ status: 400, json: { error: "no connection github" } });
    expect(readFileSync(vaultPath(), "utf8")).toBe(before);
  });

  test("a vault that cannot be read is not overwritten", async () => {
    writeFileSync(vaultPath(), "{ not json");
    expect(vaultSecret("GITHUB_TOKEN")).toBeNull();
    expect(await keep({ name: "GITHUB_TOKEN", value: "x" })).toMatchObject({ status: 400, json: { error: expect.stringContaining("isn't valid JSON") } });
    expect(readFileSync(vaultPath(), "utf8")).toBe("{ not json");
  });
});
