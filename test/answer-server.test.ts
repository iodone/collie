import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService, readApiAdminKey, writeApiJson } from "../service/main.ts";
import { hostMatches, isLoopbackHost, startApiServer } from "../service/answer-server.ts";
import { serveApi } from "./support/api.ts";

const event = await Bun.file(new URL("../protocol/fixtures/input.json", import.meta.url)).json();
/** The fixture's body has to be a file inside the state directory: that is the contract. */
const eventIn = (dir: string): Record<string, any> => ({ ...structuredClone(event), data_ref: join(dir, "event-body.json") });
const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const emptyTaskStore = async () => ({ tasks: [] });
const paths: string[] = [];
const servers: any[] = [];
afterEach(() => {
  while (servers.length) servers.pop().close();
  while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true });
});

async function post(base: string, body: unknown, path = "/reply", headers: Record<string, string> = {}): Promise<any> {
  const response = await fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function get(base: string, path: string, headers: Record<string, string> = {}): Promise<any> {
  const response = await fetch(`${base}${path}`, { headers });
  return { status: response.status, body: await response.json() };
}

describe("AssistantResult and Reply command transport", () => {
  test("CLI forwards AssistantResult and Reply without changing their fields", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-assistant-http-"));
    paths.push(dir);
    const service = {
      stateDir: dir,
      chatTurn: async (input: unknown) => ({ committed: input }),
      reply: async (input: unknown) => ({ replied: input }),
    // Partial service double: this route test exercises only these two methods.
    } as unknown as CollieService;
    const { base, server } = await serveApi(service);
    servers.push(server);
    const run = async (args: string[]) => {
      const child = Bun.spawn([
        process.execPath, new URL("../bin/collie", import.meta.url).pathname, ...args,
      ], { stdout: "pipe", stderr: "pipe", env: { ...process.env, COLLIE_API_URL: base } });
      const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
      expect([exitCode, stderr]).toEqual([0, ""]);
      return JSON.parse(stdout);
    };

    const words = "Chat only";
    const turnPath = join(dir, "turn.txt");
    writeFileSync(turnPath, words);
    const committed = await run([
      "chat", "turn", "--state-dir", dir, "--space", "collie", "--repodir", "/repo/collie",
      "--file", turnPath, "--turn-id", "turn-commit",
    ]);
    expect(committed).toEqual({ committed: {
      space: "collie", repodir: "/repo/collie", message: words, title: null, turn_id: "turn-commit",
    } });

    const replied = await run([
      "question", "answer", "--state-dir", dir, "--space", "collie", "--task", "COLL-42", "--receipt", "rc_1",
      "--message", "continue", "--turn-id", "turn-reply",
    ]);
    expect(replied).toEqual({ replied: {
      space: "collie", task_ref: "COLL-42", receipt_ref: "rc_1", message: "continue", turn_id: "turn-reply",
    } });

    const approved = await run([
      "question", "answer", "--state-dir", dir, "--request-id", "req_approval", "--option", "accept", "--turn-id", "turn-approve",
    ]);
    expect(approved).toEqual({ replied: {
      request_id: "req_approval", option: "accept", message: "", turn_id: "turn-approve",
    } });

    const continued = await run([
      "reply", "--state-dir", dir, "--request-id", "dc_question", "--option", "continue:T-1", "--turn-id", "turn-continue",
    ]);
    expect(continued).toEqual({ replied: {
      request_id: "dc_question", option: "continue:T-1", message: "", turn_id: "turn-continue",
    } });

    const commented = await run([
      "reply", "--state-dir", dir, "--request-id", "dc_question", "--message", "Just a note",
      "--comment", "--turn-id", "turn-comment",
    ]);
    expect(commented).toEqual({ replied: {
      request_id: "dc_question", message: "Just a note", comment: true, turn_id: "turn-comment",
    } });

    const refused = Bun.spawn([
      process.execPath, new URL("../bin/collie", import.meta.url).pathname,
      "reply", "--state-dir", dir, "--request-id", "dc_question", "--comment", "--option", "drop",
      "--turn-id", "turn-bad-comment",
    ], { stdout: "pipe", stderr: "pipe", env: { ...process.env, COLLIE_API_URL: base } });
    const [refusedErr, refusedCode] = await Promise.all([new Response(refused.stderr).text(), refused.exited]);
    expect(refusedCode).toBe(2);
    expect(refusedErr).toContain("--comment cannot be combined with --option");

    const stray = Bun.spawn([
      process.execPath, new URL("../bin/collie", import.meta.url).pathname,
      "reply", "--state-dir", dir, "--request-id", "dc_question", "--comment", "采用方案 B",
      "--turn-id", "turn-stray-words",
    ], { stdout: "pipe", stderr: "pipe", env: { ...process.env, COLLIE_API_URL: base } });
    const [strayErr, strayCode] = await Promise.all([new Response(stray.stderr).text(), stray.exited]);
    expect(strayCode).toBe(2);
    expect(strayErr).toContain("pass the reply text with --message");
  });

});

describe("Assistant invocation errors", () => {
  test("commit failures do not synthesize a Decision payload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-invocation-error-"));
    paths.push(dir);
    const service = {
      stateDir: dir,
      chatTurn: async () => { throw new Error("assistant invocation failed"); },
    // Partial service double: only the failing commit route is exercised.
    } as unknown as CollieService;
    const { base, server } = await serveApi(service);
    servers.push(server);
    const response = await post(base, { space: "collie", message: "hello" }, "/chat/turn");
    expect(response).toEqual({ status: 400, body: { error: "assistant invocation failed" } });
  });
});

describe("The one door", () => {
});

describe("Source polling routes", () => {
  test("POST /source/poll forwards the name and the since/until window; GET /sources lists sources", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-source-poll-route-"));
    paths.push(dir);
    const calls: unknown[] = [];
    const service = {
      stateDir: dir,
      pollSources: async (name?: string, window?: unknown) => { calls.push({ name, window }); return { polled: {} }; },
      sourceList: () => ({ sources: [{ name: "miergo-mrs", since: "2026-12-01T00:00:00Z" }] }),
    // Partial service double: only the source routes are exercised here.
    } as unknown as CollieService;
    const { base, server } = await serveApi(service);
    servers.push(server);

    const polled = await post(base, {
      name: "miergo-mrs", since: "2026-12-01T00:00:00Z", until: "2026-12-02T00:00:00Z",
    }, "/source/poll");
    expect(polled).toEqual({ status: 200, body: { polled: {} } });
    expect(calls).toEqual([{ name: "miergo-mrs", window: { since: "2026-12-01T00:00:00Z", until: "2026-12-02T00:00:00Z" } }]);

    expect(await get(base, "/sources")).toEqual({
      status: 200, body: { sources: [{ name: "miergo-mrs", since: "2026-12-01T00:00:00Z" }] },
    });

    // A malformed window is refused, never silently dropped into a steady-state poll.
    expect(await post(base, { name: "miergo-mrs", since: 12345 }, "/source/poll"))
      .toEqual({ status: 400, body: { error: "since must be an ISO timestamp" } });
    expect(await post(base, { name: "miergo-mrs", until: {} }, "/source/poll"))
      .toEqual({ status: 400, body: { error: "until must be an ISO timestamp" } });
    expect(await post(base, { name: "miergo-mrs", until: "2026-12-02T00:00:00Z" }, "/source/poll"))
      .toEqual({ status: 400, body: { error: "until requires since" } });
    expect(await post(base, { name: "miergo-mrs", since: "not-a-time" }, "/source/poll"))
      .toEqual({ status: 400, body: { error: "since is not a valid timestamp: not-a-time" } });
    expect(await post(base, {
      name: "miergo-mrs", since: "2026-12-02T00:00:00Z", until: "2026-12-01T00:00:00Z",
    }, "/source/poll")).toEqual({ status: 400, body: { error: "until is before since" } });
  });
});

describe("Admin key off loopback", () => {
  test("writeApiJson stores the admin key in api.json with 0600 permissions", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-api-json-"));
    paths.push(dir);
    const path = join(dir, "api.json");
    // An older file with loose permissions is tightened on the rewrite too.
    writeFileSync(path, JSON.stringify({ host: "127.0.0.1", port: 1 }), { mode: 0o644 });
    writeApiJson(dir, { host: "0.0.0.0", port: 2, state_dir: dir, admin_key: "key-123" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ host: "0.0.0.0", admin_key: "key-123" });
    expect(readApiAdminKey(dir)).toBe("key-123");
    // A key left by another state directory is not this service's key.
    writeApiJson(dir, { host: "0.0.0.0", port: 2, state_dir: join(dir, "other"), admin_key: "key-456" });
    expect(readApiAdminKey(dir)).toBe("");
  });

  test("a non-loopback API refuses command routes without the admin key; loopback keeps working without it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-api-key-"));
    paths.push(dir);
    const service = {
      stateDir: dir,
      ledger: { count: () => 0 },
      status: () => ({ service: "collie", ok: true }),
      tickTasks: async () => ({ ok: true }),
    // Partial service double: only the routes exercised here.
    } as unknown as CollieService;

    const server = startApiServer(service, 0, "0.0.0.0", { adminKey: "admin-secret" });
    servers.push(server);
    await new Promise<void>((resolve) => { if (server.listening) resolve(); else server.once("listening", () => resolve()); });
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    expect((await get(base, "/status")).status).toBe(401);
    expect((await get(base, "/status", { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post(base, {}, "/task/tick")).status).toBe(401);
    expect(await get(base, "/status", { authorization: "Bearer admin-secret" }))
      .toEqual({ status: 200, body: { service: "collie", ok: true } });
    expect((await get(base, "/status", { authorization: "bearer admin-secret" })).status).toBe(200);
    expect((await post(base, {}, "/task/tick", { authorization: "Bearer admin-secret" })).status).toBe(200);

    // On loopback the CLI, mods and tests keep working without sending a key.
    const local = await serveApi(service, { adminKey: "admin-secret" });
    servers.push(local.server);
    expect((await get(local.base, "/status")).status).toBe(200);
  });

  test("an empty bind host is not loopback and IPv4-mapped addresses match their IPv4 host", () => {
    expect(isLoopbackHost("")).toBe(false);
    expect(isLoopbackHost("   ")).toBe(false);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("::")).toBe(false);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);

    // A dual-stack wildcard socket reports ::ffff:127.0.0.1 for an IPv4 loopback client.
    expect(hostMatches("127.0.0.1:8787", "::ffff:127.0.0.1", 8787)).toBe(true);
    expect(hostMatches("192.168.1.5:8787", "::ffff:192.168.1.5", 8787)).toBe(true);
    expect(hostMatches("127.0.0.1:8787", "127.0.0.1", 9999)).toBe(false);
    expect(hostMatches("evil.example:8787", "127.0.0.1", 8787)).toBe(false);
  });

  test("the CLI sends the admin key from api.json as a bearer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-api-key-cli-"));
    paths.push(dir);
    const root = join(dir, "root");
    const state = join(root, ".local", "state", "collie");
    mkdirSync(state, { recursive: true });
    const service = {
      stateDir: state,
      ledger: { count: () => 0 },
      status: () => ({ service: "collie", ok: true }),
    // Partial service double: only /status is exercised by `collie service status`.
    } as unknown as CollieService;
    const server = startApiServer(service, 0, "0.0.0.0", { adminKey: "admin-secret" });
    servers.push(server);
    await new Promise<void>((resolve) => { if (server.listening) resolve(); else server.once("listening", () => resolve()); });
    const { port } = server.address() as { port: number };
    writeApiJson(state, { host: "127.0.0.1", port, state_dir: state, admin_key: "admin-secret" });

    const run = async () => {
      const child = Bun.spawn([process.execPath, new URL("../bin/collie", import.meta.url).pathname, "service", "status", "--root", root], {
        stdout: "pipe", stderr: "pipe", env: { ...process.env, COLLIE_API_URL: "" },
      });
      const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
      return { exitCode, stdout, stderr };
    };
    const accepted = await run();
    expect(accepted.exitCode).toBe(0);
    expect(JSON.parse(accepted.stdout)).toMatchObject({ service: "collie", ok: true });

    // Without the key in api.json the same command is refused by the non-loopback server.
    writeApiJson(state, { host: "127.0.0.1", port, state_dir: state });
    const refused = await run();
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("an admin key is required");
  });

  test("COLLIE_API_URL keeps the key for the same service and sends none to another host", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-api-key-url-"));
    paths.push(dir);
    const root = join(dir, "root");
    const state = join(root, ".local", "state", "collie");
    mkdirSync(state, { recursive: true });
    const service = {
      stateDir: state,
      ledger: { count: () => 0 },
      status: () => ({ service: "collie", ok: true }),
    // Partial service double: only /status is exercised by `collie service status`.
    } as unknown as CollieService;
    const server = startApiServer(service, 0, "0.0.0.0", { adminKey: "admin-secret" });
    servers.push(server);
    await new Promise<void>((resolve) => { if (server.listening) resolve(); else server.once("listening", () => resolve()); });
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    writeApiJson(state, { host: "0.0.0.0", port, state_dir: state, admin_key: "admin-secret" });

    const run = async (url: string, env: Record<string, string> = {}) => {
      const child = Bun.spawn([process.execPath, new URL("../bin/collie", import.meta.url).pathname, "service", "status", "--root", root], {
        stdout: "pipe", stderr: "pipe", env: { ...process.env, COLLIE_API_URL: url, ...env },
      });
      const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
      return { exitCode, stdout, stderr };
    };

    // Same address as api.json: the CLI attaches the stored admin key.
    expect((await run(base)).exitCode).toBe(0);
    // A different host name for the same port is not the api.json address: the key is not leaked,
    // and the command is refused until the person supplies COLLIE_ADMIN_KEY explicitly.
    const aliased = `http://localhost:${port}`;
    const noKey = await run(aliased);
    expect(noKey.exitCode).toBe(2);
    expect(noKey.stderr).toContain("an admin key is required");
    expect((await run(aliased, { COLLIE_ADMIN_KEY: "admin-secret" })).exitCode).toBe(0);
  });
});

describe("Service-owned Task command transport", () => {
  test("POST /task forwards the command to the service's own task layer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-task-http-"));
    paths.push(dir);
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => { calls.push(args); return { tasks: [] }; } },
    });
    const { base, server } = await serveApi(service);
    servers.push(server);
    const response = await post(base, { argv: ["list", "--all", "--json"] }, "/task");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ tasks: [] });
    expect(calls).toEqual([["list", "--all", "--json"]]);
  });
});

describe("Native event ingress", () => {
  test("only /v1/ingress is a public ingress contract", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-surface-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const { base, server } = await serveApi(service);
    servers.push(server);
    for (const path of ["/message", "/request"]) {
      const response = await post(base, { space: "collie", goal: "status?" }, path);
      expect(response.status).toBe(404);
    }
  });

});

describe("HTTP delivery and authenticated client space", () => {
  test("POST /assistant/retry and /deliver forward source and Decision ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-deliver-http-"));
    paths.push(dir);
    const service = {
      stateDir: dir,
      retryMessage: async (id: string) => ({ retried: id }),
      deliver: async (id: string) => ({ delivered: id }),
    // Partial service double: only the retry and delivery routes are exercised.
    } as unknown as CollieService;
    const { base, server } = await serveApi(service);
    servers.push(server);

    const retried = await post(base, { message: "msg_source" }, "/assistant/retry");
    expect(retried).toEqual({ status: 200, body: { retried: "msg_source" } });
    const delivered = await post(base, { decisionId: "dc_authorized" }, "/deliver");
    expect(delivered).toEqual({ status: 200, body: { delivered: "dc_authorized" } });
  });

  test("an app files into its own Space, and only into it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-client-space-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const { base, server } = await serveApi(service);
    servers.push(server);
    const app = await service.createApp({ name: "automation", space: "configured" });
    const auth = { authorization: `Bearer ${app.key}` };

    // Nothing asked for: the app's own Space is the candidate.
    const withoutSpace = eventIn(dir);
    delete withoutSpace.space_candidates;
    const response = await post(base, withoutSpace, "/v1/ingress", auth);
    expect(response.status).toBe(200);
    expect(response.body.event.space_candidates).toEqual(["configured"]);

    // Named outright: its own Space is the same thing, another Space is refused.
    const own = { ...eventIn(dir), id: "ev_ownsspace01", key: "mr!93@own-space", revision: { kind: "git", value: "own-space" }, space_candidates: ["configured"] };
    expect((await post(base, own, "/v1/ingress", auth)).status).toBe(200);
    const foreign = { ...eventIn(dir), id: "ev_explicits01", key: "mr!93@explicit-space", revision: { kind: "git", value: "explicit-space" }, space_candidates: ["explicit"] };
    const refused = await post(base, foreign, "/v1/ingress", auth);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("may only file into configured");
    // No key at all is no way in, not even from this machine.
    expect((await post(base, withoutSpace, "/v1/ingress")).status).toBe(401);
  });
});

describe("Event status", () => {
  test("GET /v1/events/:id returns event and Decision history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-event-status-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const { base, server } = await serveApi(service);
    servers.push(server);
    const app = await service.createApp({ name: "test", space: "collie" });
    const accepted = await post(base, eventIn(dir), "/v1/ingress", { authorization: `Bearer ${app.key}` });
    const response = await get(base, `/v1/events/${accepted.body.event.id}`);
    expect(response.status).toBe(200);
    expect(response.body.event.id).toBe(accepted.body.event.id);
    expect(Array.isArray(response.body.decisions)).toBe(true);
  });
});

describe("Collie service health", () => {
  test("/task watchdog fails fast and health shows the failure until a command succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-task-watchdog-"));
    paths.push(dir);
    let mode: "hang" | "ok" = "hang";
    const pending: Array<() => void> = [];
    const service = {
      stateDir: dir,
      ledger: { count: () => 0 },
      taskCommand: (argv: string[]) => mode === "hang"
        ? new Promise((resolve) => { pending.push(() => resolve({ argv })); })
        : Promise.resolve({ argv }),
    } as unknown as CollieService;
    const { base, server } = await serveApi(service, { taskTimeoutMs: 80 });
    servers.push(server);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 900);
    let response: { status: number; body: any };
    const started = Date.now();
    try {
      const raw = await fetch(`${base}/task`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["show", "MIER-1", "--json"] }), signal: controller.signal,
      });
      response = { status: raw.status, body: await raw.json() };
    } catch (error) {
      response = { status: 0, body: { error: String(error) } };
    } finally {
      clearTimeout(timer);
    }
    expect(response.status).toBe(504);
    expect(response.body.error).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(900);

    const degraded = await get(base, "/health");
    expect(degraded.body.ok).toBe(false);
    expect(degraded.body.task).toMatchObject({ ok: false });
    expect(degraded.body.task.error).toContain("timed out");
    // The handler is still running after the watchdog answered, so health keeps counting it.
    expect(degraded.body.task.in_flight).toBe(1);

    // The CLI reports the same failure instead of hanging.
    const cli = Bun.spawn([process.execPath, new URL("../bin/collie", import.meta.url).pathname, "service", "health"], {
      stdout: "pipe", stderr: "pipe", env: { ...process.env, COLLIE_API_URL: base, HOME: dir },
    });
    expect(await cli.exited).toBe(1);
    expect(JSON.parse(await new Response(cli.stdout).text())).toMatchObject({ ok: false });

    // A later successful command clears the failure.
    mode = "ok";
    while (pending.length) pending.shift()!();
    expect((await get(base, "/health")).body.task).toMatchObject({ ok: false, in_flight: 0 });
    expect((await post(base, { argv: ["list", "--json"] }, "/task")).status).toBe(200);
    expect((await get(base, "/health")).body.ok).toBe(true);
  });

  test("a synchronous command timeout marks health degraded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-task-sync-timeout-"));
    paths.push(dir);
    let fail = true;
    const service = {
      stateDir: dir,
      ledger: { count: () => 0 },
      taskCommand: async (argv: string[]) => {
        if (fail) throw new Error("git rev-parse timed out after 5000ms");
        return { argv };
      },
    } as unknown as CollieService;
    const { base, server } = await serveApi(service, { taskTimeoutMs: 500 });
    servers.push(server);

    const failed = await post(base, { argv: ["show", "MIER-1", "--json"] }, "/task");
    expect(failed.status).toBe(400);
    expect(failed.body.error).toContain("timed out");
    const degraded = await get(base, "/health");
    expect(degraded.body.ok).toBe(false);
    expect(degraded.body.task.error).toContain("timed out");

    fail = false;
    expect((await post(base, { argv: ["list", "--json"] }, "/task")).status).toBe(200);
    expect((await get(base, "/health")).body.ok).toBe(true);
  });

  test("a later successful command clears health even when the timed-out handler never settles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-task-never-settles-"));
    paths.push(dir);
    let calls = 0;
    const service = {
      stateDir: dir,
      ledger: { count: () => 0 },
      taskCommand: (argv: string[]) => {
        calls += 1;
        return calls === 1 ? new Promise(() => {}) : Promise.resolve({ argv });
      },
    } as unknown as CollieService;
    const { base, server } = await serveApi(service, { taskTimeoutMs: 80 });
    servers.push(server);

    expect((await post(base, { argv: ["show", "MIER-1", "--json"] }, "/task")).status).toBe(504);
    const degraded = await get(base, "/health");
    expect(degraded.body.ok).toBe(false);
    expect(degraded.body.task.in_flight).toBe(1);

    expect((await post(base, { argv: ["list", "--json"] }, "/task")).status).toBe(200);
    const recovered = await get(base, "/health");
    expect(recovered.body.ok).toBe(true);
    expect(recovered.body.task.in_flight).toBe(1);
  });

  test("a timed-out handler's late rejection does not re-degrade recovered health", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-task-late-reject-"));
    paths.push(dir);
    let rejectFirst: ((error: Error) => void) | undefined;
    let calls = 0;
    const service = {
      stateDir: dir,
      ledger: { count: () => 0 },
      taskCommand: (argv: string[]) => {
        calls += 1;
        return calls === 1
          ? new Promise((_, reject) => { rejectFirst = reject as (error: Error) => void; })
          : Promise.resolve({ argv });
      },
    } as unknown as CollieService;
    const { base, server } = await serveApi(service, { taskTimeoutMs: 80 });
    servers.push(server);

    expect((await post(base, { argv: ["slow"] }, "/task")).status).toBe(504);
    expect((await post(base, { argv: ["list", "--json"] }, "/task")).status).toBe(200);
    expect((await get(base, "/health")).body.ok).toBe(true);

    rejectFirst!(new Error("assistant timed out after 50ms"));
    await Bun.sleep(10);
    const health = await get(base, "/health");
    expect(health.body.ok).toBe(true);
    expect(health.body.task.in_flight).toBe(0);
  });

  test("COLLIE_TASK_TIMEOUT_MS configures the watchdog without ApiOptions", async () => {
    const previous = process.env.COLLIE_TASK_TIMEOUT_MS;
    process.env.COLLIE_TASK_TIMEOUT_MS = "80";
    try {
      const dir = mkdtempSync(join(tmpdir(), "collie-task-env-timeout-"));
      paths.push(dir);
      const service = {
        stateDir: dir,
        ledger: { count: () => 0 },
        taskCommand: () => new Promise(() => {}),
      } as unknown as CollieService;
      const { base, server } = await serveApi(service);
      servers.push(server);
      const started = Date.now();
      const response = await post(base, { argv: ["list", "--json"] }, "/task");
      expect(response.status).toBe(504);
      expect(Date.now() - started).toBeLessThan(900);
    } finally {
      if (previous === undefined) delete process.env.COLLIE_TASK_TIMEOUT_MS;
      else process.env.COLLIE_TASK_TIMEOUT_MS = previous;
    }
  });

  test("collie task fails fast when /task is stuck", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-task-cli-watchdog-"));
    paths.push(dir);
    const service = {
      stateDir: dir,
      ledger: { count: () => 0 },
      taskCommand: () => new Promise(() => {}),
    } as unknown as CollieService;
    const { base, server } = await serveApi(service, { taskTimeoutMs: 80 });
    servers.push(server);
    const child = Bun.spawn([process.execPath, new URL("../bin/collie", import.meta.url).pathname, "task", "--root", dir, "show", "MIER-1", "--json"], {
      stdout: "pipe", stderr: "pipe", env: { ...process.env, COLLIE_API_URL: base, HOME: dir },
    });
    const started = Date.now();
    const code = await Promise.race([
      child.exited,
      Bun.sleep(1_000).then(() => { child.kill("SIGKILL"); return "hung" as const; }),
    ]);
    const stderr = await new Response(child.stderr).text();
    expect(code).not.toBe("hung");
    expect(code).not.toBe(0);
    expect(stderr).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
