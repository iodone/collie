import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { once } from "node:events";
import { CollieService } from "../service/main.ts";
import { startAnswerServer, startIngressServer } from "../service/answer-server.ts";

const event = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();
const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const emptyTaskStore = async () => ({ tasks: [] });
const paths: string[] = [];
const servers: any[] = [];
afterEach(() => {
  while (servers.length) servers.pop().close();
  while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true });
});

function post(socketPath: string, body: unknown, path = "/reply", headers: Record<string, string> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

function get(socketPath: string, path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "GET" }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("CoordinatorResult and Reply command transport", () => {
  test("CLI forwards CoordinatorResult and Reply without changing their fields", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-coordinator-http-"));
    paths.push(dir);
    const service = {
      stateDir: dir,
      commitCoordinatorResult: async (input: unknown) => ({ committed: input }),
      reply: async (input: unknown) => ({ replied: input }),
    // Partial service double: this route test exercises only these two methods.
    } as unknown as CollieService;
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const run = async (args: string[]) => {
      const child = Bun.spawn([
        Bun.which("python3") ?? "python3", new URL("../bin/collie", import.meta.url).pathname, ...args,
      ], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
      expect([exitCode, stderr]).toEqual([0, ""]);
      return JSON.parse(stdout);
    };

    const coordinatorResult = { decision: null, request: null, message: "Chat only" };
    const resultPath = join(dir, "coordinator-result.json");
    writeFileSync(resultPath, JSON.stringify(coordinatorResult));
    const committed = await run([
      "coordinator", "commit", "--state-dir", dir, "--space", "collie",
      "--file", resultPath, "--turn-id", "turn-commit",
    ]);
    expect(committed).toEqual({ committed: {
      space: "collie", result: coordinatorResult, turn_id: "turn-commit",
    } });

    const replied = await run([
      "reply", "--state-dir", dir, "--space", "collie", "--task", "COLL-42", "--receipt", "rc_1",
      "--message", "continue", "--turn-id", "turn-reply",
    ]);
    expect(replied).toEqual({ replied: {
      space: "collie", task_ref: "COLL-42", receipt_ref: "rc_1", message: "continue", turn_id: "turn-reply",
    } });

    const approved = await run([
      "reply", "--state-dir", dir, "--request-id", "req_approval", "--option", "accept", "--turn-id", "turn-approve",
    ]);
    expect(approved).toEqual({ replied: {
      request_id: "req_approval", option: "accept", message: "", turn_id: "turn-approve",
    } });
  });

  test("old Decision and Card routes are not registered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-old-routes-"));
    paths.push(dir);
    // No methods are needed because every legacy route must be rejected first.
    const server = startAnswerServer({ stateDir: dir } as unknown as CollieService, join(dir, "service.sock"));
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    for (const path of ["/decision", "/decision/run", "/decision/archive", "/answer"]) {
      expect((await post(join(dir, "service.sock"), {}, path)).status).toBe(404);
    }
  });
});

describe("Coordinator invocation errors", () => {
  test("commit failures do not synthesize a Decision payload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-invocation-error-"));
    paths.push(dir);
    const service = {
      stateDir: dir,
      commitCoordinatorResult: async () => { throw new Error("coordinator invocation failed"); },
    // Partial service double: only the failing commit route is exercised.
    } as unknown as CollieService;
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const response = await post(socket, { space: "collie", result: { decision: null, request: null, message: "hello" } }, "/coordinator/result");
    expect(response).toEqual({ status: 400, body: { error: "coordinator invocation failed" } });
  });
});

describe("TCP ingress surface", () => {
  test("TCP listener exposes only /v1/ingress and /health", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-surface-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const server = startIngressServer(service, 0, "127.0.0.1");
    servers.push(server);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as any).port;
    const post = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect((await post("/ticket")).status).toBe(404);
    expect((await post("/coordinator/result")).status).toBe(404);
    // There is no vendor webhook surface: external events are read, not pushed.
    expect((await post("/v1/in/gitlab")).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    expect((await post("/v1/ingress")).status).toBe(401);
  });
});

describe("Service-owned Task command transport", () => {
  test("POST /task forwards the command to the service adapter boundary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-task-http-"));
    paths.push(dir);
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: dir, ruleset,
      agent: { run: async (args: string[]) => { calls.push(args); return { tasks: [] }; } },
    });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const response = await post(socket, { argv: ["list", "--all", "--json"] }, "/task");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ tasks: [] });
    // A read command is handed every store's resolved values too: the adapter answers from them.
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 3)).toEqual(["list", "--all", "--json"]);
    expect(calls[0][3]).toBe("--task-store");
    const store = JSON.parse(calls[0][4]);
    expect(store.everywhere).toBeDefined();
    expect(store.spaces).toBeDefined();
  });
});

describe("Native event ingress", () => {
  test("only /v1/ingress is a public ingress contract", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-surface-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    for (const path of ["/message", "/request", "/v1/in/gitlab"]) {
      const response = await post(socket, { space: "collie", goal: "status?" }, path);
      expect(response.status).toBe(404);
    }
  });

  test("POST /v1/ingress accepts and dispatches a Collie Event", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");

    const response = await post(socket, event, "/v1/ingress");
    expect(response.status).toBe(200);
    expect(["accepted", "merged", "duplicate", "recorded"]).toContain(response.body.status);
    expect(response.body.event.source).toBe(event.source);
    expect(Array.isArray(response.body.results)).toBe(true);
  });
});

describe("HTTP delivery and authenticated client space", () => {
  test("POST /coordinator/retry and /deliver forward source and Decision ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-deliver-http-"));
    paths.push(dir);
    const service = {
      stateDir: dir,
      retryMessage: async (id: string) => ({ retried: id }),
      deliver: async (id: string) => ({ delivered: id }),
    // Partial service double: only the retry and delivery routes are exercised.
    } as unknown as CollieService;
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");

    const retried = await post(socket, { message: "msg_source" }, "/coordinator/retry");
    expect(retried).toEqual({ status: 200, body: { retried: "msg_source" } });
    const delivered = await post(socket, { decisionId: "dc_authorized" }, "/deliver");
    expect(delivered).toEqual({ status: 200, body: { delivered: "dc_authorized" } });
  });

  test("authenticated client space defaults only Events without an explicit space", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-client-space-"));
    paths.push(dir);
    const vault = mkdtempSync(join(tmpdir(), "collie-client-vault-"));
    paths.push(vault);
    writeFileSync(join(vault, "vault.json"), JSON.stringify({ version: 1, secrets: { "ingress-token": "secret" } }));
    writeFileSync(join(dir, "sources.json"), JSON.stringify({
      clients: { automation: { token_ref: "ingress-token", space: "configured" } },
    }));
    const previousVault = process.env.COLLIE_SECRETS_HOME;
    process.env.COLLIE_SECRETS_HOME = vault;
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const withoutSpace = structuredClone(event);
    delete withoutSpace.space_candidates;
    const response = await post(socket, withoutSpace, "/v1/ingress", { authorization: "Bearer secret" });
    expect(response.status).toBe(200);
    expect(response.body.event.space_candidates).toEqual(["configured"]);

    const explicit = { ...structuredClone(event), id: "ev_explicits01", key: "explicit-space", space_candidates: ["explicit"] };
    const preserved = await post(socket, explicit, "/v1/ingress", { authorization: "Bearer secret" });
    expect(preserved.status).toBe(200);
    expect(preserved.body.event.space_candidates).toEqual(["explicit"]);
    if (previousVault === undefined) delete process.env.COLLIE_SECRETS_HOME; else process.env.COLLIE_SECRETS_HOME = previousVault;
  });
});

describe("Pull source ingress", () => {
  test("POST /source/poll reads one source now and lands its Events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-source-http-"));
    const vault = mkdtempSync(join(tmpdir(), "collie-source-vault-"));
    paths.push(dir, vault);
    writeFileSync(join(vault, "vault.json"), JSON.stringify({ version: 1, secrets: { "gitlab-readonly": "tok" } }));
    writeFileSync(join(dir, "sources.json"), JSON.stringify({
      connections: { "gitlab-internal": { provider: "gitlab", api_base_url: "https://git.n.xiaomi.com/api/v4", token_ref: "gitlab-readonly" } },
      sources: { "miergo-mrs": { connection: "gitlab-internal", kinds: ["merge_request"], repos: ["olap/miergo"], states: ["opened"], every: "60s", space_map: { "olap/miergo": "spf57" } } },
    }));
    const previousVault = process.env.COLLIE_SECRETS_HOME;
    process.env.COLLIE_SECRETS_HOME = vault;
    const item = {
      iid: 169, title: "ALTER operator/clientId", state: "opened",
      web_url: "https://git.n.xiaomi.com/olap/miergo/-/merge_requests/169",
      created_at: "2026-12-01T10:00:00.000+08:00", updated_at: "2026-12-07T11:38:58.555+08:00",
    };
    const service = new CollieService({
      stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore },
      poll: { fetchItems: async () => [item] },
    });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const response = await post(socket, { name: "miergo-mrs" }, "/source/poll");
    expect(response.status).toBe(200);
    expect(response.body.polled["miergo-mrs"]).toMatchObject({ events: 1, refused: 0, errors: [] });
    expect(service.ledger.events[0]).toMatchObject({ source: "gitlab", object: { kind: "mr", id: "olap/miergo!169" } });
    expect(service.ledger.events[0].space_candidates).toEqual(["spf57"]);
    if (previousVault === undefined) delete process.env.COLLIE_SECRETS_HOME; else process.env.COLLIE_SECRETS_HOME = previousVault;
  });

  test("what a native client sent is recorded for the Push page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-client-activity-"));
    paths.push(dir);
    writeFileSync(join(dir, "sources.json"), JSON.stringify({
      clients: { automation: { token_env: "COLLIE_TEST_INGRESS_TOKEN", space: "configured" } },
    }));
    const previous = process.env.COLLIE_TEST_INGRESS_TOKEN;
    process.env.COLLIE_TEST_INGRESS_TOKEN = "secret";
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const response = await post(socket, event, "/v1/ingress", { authorization: "Bearer secret" });
    expect(response.status).toBe(200);
    const activity = JSON.parse(readFileSync(join(dir, "ingress-activity.json"), "utf8"));
    expect(activity.clients.automation.counts.accepted).toBe(1);
    expect(activity.clients.automation.last_event_at).toBeTruthy();
    expect(activity.clients.automation.last_error).toBeNull();
    if (previous === undefined) delete process.env.COLLIE_TEST_INGRESS_TOKEN; else process.env.COLLIE_TEST_INGRESS_TOKEN = previous;
  });

  test("GET /v1/events/:id returns event and Decision history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-event-status-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const accepted = await post(socket, event, "/v1/ingress");
    const response = await get(socket, `/v1/events/${accepted.body.event.id}`);
    expect(response.status).toBe(200);
    expect(response.body.event.id).toBe(accepted.body.event.id);
    expect(Array.isArray(response.body.decisions)).toBe(true);
  });
});

describe("Collie service health", () => {
  test("GET /health reports the running service", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-health-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");

    const response = await get(socket, "/health");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, service: "collie", state_dir: dir });
    expect(response.body.pid).toBeGreaterThan(0);
    expect(response.body.uptime_ms).toBeGreaterThanOrEqual(0);
  });

  test("GET /inbox returns the service-owned projection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-inbox-route-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: async (args) => {
      if (args[0] === "list") return [];
      return emptyTaskStore();
    } } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const response = await get(socket, "/inbox");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ decisions: [], task_groups: [], receipts: [], decision_history: [] });
  });
});

describe("the settings endpoints", () => {
  test("they read and write every scope through the service", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-settings-http-"));
    paths.push(dir);
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ everywhere: { tasks: { max_running: 1 } } }));
    const service = new CollieService({
      stateDir: dir, configDir: dir, ruleset, settingsPath,
      runtime: { run: async () => JSON.stringify({ health: { cpu: 5, cores: 2, load: 0.1, memory: 10, mem_total: 100, mem_used: 10, disk: 20, disks: [] } }) },
    });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");

    const everywhere = await get(socket, "/settings/workspace");
    expect(everywhere.status).toBe(200);
    expect(everywhere.body.scope).toBe("everywhere");
    expect(everywhere.body.tasks.max_running).toEqual({ value: 1, source: "everywhere", own: true });

    const written = await post(socket, { layer: "space", space: "alpha", kind: "task", key: "base", value: "release" }, "/settings/workspace/write");
    expect(written.status).toBe(200);
    expect(written.body.tasks.base).toEqual({ value: "release", source: "space", own: true });

    const space = await get(socket, "/settings/workspace?space=alpha");
    expect(space.body.scope).toBe("space");
    expect(space.body.tasks.base).toEqual({ value: "release", source: "space", own: true });

    const machines = await get(socket, "/settings/machines");
    expect(machines.status).toBe(200);
    expect(machines.body.scope).toBe("everywhere");
    expect(machines.body.limits.start_memory).toEqual({ value: 80, source: "default", own: false });
    expect(machines.body.health).toMatchObject({ cpu: 5 });

    const refused = await post(socket, { layer: "everywhere", kind: "task", key: "worktrees", value: false }, "/settings/workspace/write");
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("unknown task setting: worktrees");
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).everywhere.tasks.worktrees).toBeUndefined();
  });
});
