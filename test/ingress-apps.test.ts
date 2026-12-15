// The ingress surface main's settings mod reads and writes: the Spaces Collie may act in, the apps
// that may post events (their key is returned once and only its hash and prefix are kept), the
// three maps of sources.json with the pace and the last checks, and what the vault-backed
// connection checks say. Nothing here ever returns a token or a key.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server } from "node:net";
import { CollieService } from "../service/main.ts";
import { startAnswerServer } from "../service/answer-server.ts";

const REPO = resolve(import.meta.dir, "..");
const base = mkdtempSync(join(tmpdir(), "collie-ingress-apps-"));
const configDir = join(base, "config");
const socket = join(base, "service.sock");
const savedHome = process.env.COLLIE_SECRETS_HOME;
const calls: { url: string; token: string }[] = [];
let server: Server;
let service: CollieService;

const fetchFn = async (url: string, init: { headers: Record<string, string> }) => {
  calls.push({ url, token: init.headers.authorization ?? init.headers["private-token"] ?? "" });
  if (url.endsWith("/user")) return { ok: true, status: 200, statusText: "OK", json: async () => ({ login: "octocat" }) };
  if (url.includes("/repos/")) return { ok: true, status: 200, statusText: "OK", json: async () => ({}) };
  return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
};

beforeAll(async () => {
  process.env.COLLIE_SECRETS_HOME = join(base, "secrets");
  const ruleset = await Bun.file(join(REPO, "protocol/fixtures/ruleset.json")).json();
  service = new CollieService({
    stateDir: join(base, "state"), configDir, ruleset, check: { fetch: fetchFn as never },
    workspaces: { spf57: { folder: "/srv/miergo" }, collie: { folder: "/srv/collie" } },
  });
  writeFileSync(join(configDir, "sources.json"), `${JSON.stringify({
    connections: { github: { provider: "github", api_base_url: "https://api.github.com" } },
    sources: { collie: { connection: "github", repos: ["iodone/collie"], space: "collie" } },
    clients: { "old-automation": { token: "plaintext" } },
  }, null, 2)}\n`);
  server = startAnswerServer(service, socket);
  await new Promise((ready) => server.once("listening", ready));
});

afterAll(() => {
  server?.close();
  if (savedHome === undefined) delete process.env.COLLIE_SECRETS_HOME;
  else process.env.COLLIE_SECRETS_HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`http://localhost${path}`, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), unix: socket,
  } as any);
  return { status: response.status, json: await response.json() };
}

const file = (): any => JSON.parse(readFileSync(join(configDir, "sources.json"), "utf8"));

describe("the Spaces Collie may act in", () => {
  test("the registry, sorted by id", async () => {
    expect((await call("GET", "/spaces")).json).toEqual({
      spaces: [
        { id: "collie", name: null, folder: "/srv/collie" },
        { id: "spf57", name: null, folder: "/srv/miergo" },
      ],
    });
  });
});

describe("apps: a key returned once", () => {
  test("create, list, rotate and remove; the file keeps a hash and a prefix, never the key", async () => {
    const created = await call("POST", "/app", { name: "ci", space: "collie" });
    expect(created.status).toBe(200);
    const key: string = created.json.key;
    expect(key).toMatch(/^collie_sk_[A-Za-z0-9_-]{16,}$/);
    expect(created.json.key_prefix).toBe(key.slice(0, 16));
    expect(file().apps.ci).toEqual({ space: "collie", key_sha256: expect.any(String), key_prefix: key.slice(0, 16) });
    expect(readFileSync(join(configDir, "sources.json"), "utf8")).not.toContain(key);

    const listed = await call("GET", "/apps");
    expect(listed.json.apps).toEqual([{ name: "ci", key_prefix: key.slice(0, 16), space: "collie", enabled: true, activity: null }]);
    // Clients from before apps cannot be verified any more: the page is told to recreate them.
    expect(listed.json.legacy_clients).toEqual(["old-automation"]);

    expect((await call("POST", "/app", { name: "ci", space: "collie" })).json.error).toBe("app ci already exists");
    expect((await call("POST", "/app", { name: "ci", space: "Not A Space" })).json.error).toBe("an app names the Space it may file into");

    const hashBefore = file().apps.ci.key_sha256;
    const rotated = await call("POST", "/app/rotate", { name: "ci" });
    expect(rotated.status).toBe(200);
    expect(rotated.json.key).not.toBe(key);
    expect(file().apps.ci.key_sha256).not.toBe(hashBefore);
    expect(file().apps.ci.key_prefix).toBe(rotated.json.key.slice(0, 16));

    expect((await call("POST", "/app/rotate", { name: "nope" })).json.error).toBe("unknown app nope");
    expect((await call("POST", "/app/remove", { name: "ci" })).json).toEqual({ app: "ci", removed: true });
    expect(file().apps.ci).toBeUndefined();
    expect((await call("POST", "/app/remove", { name: "ci" })).json.error).toBe("unknown app ci");
  });
});

describe("the ingress view", () => {
  test("the file's three maps, the pace, the checks, the activity and the listener", async () => {
    const view = (await call("GET", "/ingress")).json;
    expect(Object.keys(view)).toEqual(["connections", "sources", "apps", "legacy_clients", "poll", "checks", "secrets_error", "activity", "listener"]);
    expect(view.connections.github).toMatchObject({ provider: "github", api_base_url: "https://api.github.com" });
    expect(view.sources.collie).toMatchObject({ connection: "github", repos: ["iodone/collie"] });
    expect(view.legacy_clients).toEqual(["old-automation"]);
    expect(view.listener).toBeNull();
    expect(view.activity).toEqual({ sources: {}, clients: {} });
  });

  test("a partial write keeps what it does not name, and the pace sits above the sources", async () => {
    await service.writeIngressConfig({ connection: "github", value: { token_ref: "GITHUB_TOKEN" } });
    await service.writeIngressConfig({ every: "10m" });
    await service.writeIngressConfig({ source: "collie", value: { states: ["open"] } });
    expect(file().connections.github).toEqual({ provider: "github", api_base_url: "https://api.github.com", token_ref: "GITHUB_TOKEN" });
    expect(file().sources.collie).toEqual({ connection: "github", repos: ["iodone/collie"], space: "collie", states: ["open"] });
    expect(file().poll).toEqual({ every: "10m" });
  });
});

describe("connection checks", () => {
  test("a token kept in the vault is found, the API is asked, and nothing returns the token", async () => {
    const kept = await call("POST", "/v1/secret", { name: "GITHUB_TOKEN", value: "ghp_example_value", connection: "github" });
    expect(kept.json).toEqual({ ok: true, name: "GITHUB_TOKEN" });
    expect(file().connections.github.token_ref).toBe("GITHUB_TOKEN");

    const view = (await call("GET", "/ingress")).json;
    expect(view.checks.connections.github).toMatchObject({ vault: true, api: { ok: true, who: "octocat" } });
    expect(view.checks.repos.collie).toMatchObject({ ok: true });
    expect(view.secrets_error).toBeNull();
    expect(JSON.stringify(view)).not.toContain("ghp_example_value");
    // The call carried the vault's token, and it was never logged anywhere the page reads.
    expect(calls.some((entry) => entry.url === "https://api.github.com/user" && entry.token.replace(/^Bearer /, "") === "ghp_example_value")).toBe(true);

    expect((await call("POST", "/v1/secret", { name: "OTHER", value: "x", connection: "gitlab" })).json.error).toBe("no connection gitlab");
  });
});
