import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  delete process.env.COLLIE_TEST_GITLAB_TOKEN;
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
        process.execPath, new URL("../bin/collie", import.meta.url).pathname, ...args,
      ], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
      expect([exitCode, stderr]).toEqual([0, ""]);
      return JSON.parse(stdout);
    };

    const coordinatorResult = { decision: null, request: null, message: "Chat only" };
    const resultPath = join(dir, "coordinator-result.json");
    writeFileSync(resultPath, JSON.stringify(coordinatorResult));
    const committed = await run([
      "coordinator", "commit", "--state-dir", dir, "--space", "collie", "--project", "collie",
      "--file", resultPath, "--turn-id", "turn-commit",
    ]);
    expect(committed).toEqual({ committed: {
      space: "collie", project: "collie", result: coordinatorResult, turn_id: "turn-commit",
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
  test("TCP listener exposes only /v1/ingress and /v1/in/<source>", async () => {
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
    expect(calls).toEqual([["list", "--all", "--json"]]);
  });
});

describe("Native event ingress", () => {
  test("only /v1/ingress and /v1/in/<source> are public ingress contracts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-surface-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    for (const path of ["/message", "/request"]) {
      const response = await post(socket, { space: "collie", goal: "status?" }, path);
      expect(response.status).toBe(404);
    }
  });

  test("POST /v1/ingress accepts and dispatches a Collie Event", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const app = await service.createApp({ name: "test", space: "collie" });

    const response = await post(socket, event, "/v1/ingress", { authorization: `Bearer ${app.key}` });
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

  test("an app files into its own Space, and only into it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-client-space-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const app = await service.createApp({ name: "automation", space: "configured" });
    const auth = { authorization: `Bearer ${app.key}` };

    // Nothing asked for: the app's own Space is the candidate.
    const withoutSpace = structuredClone(event);
    delete withoutSpace.space_candidates;
    const response = await post(socket, withoutSpace, "/v1/ingress", auth);
    expect(response.status).toBe(200);
    expect(response.body.event.space_candidates).toEqual(["configured"]);

    // Named outright: its own Space is the same thing, another Space is refused.
    const own = { ...structuredClone(event), id: "ev_ownsspace01", key: "own-space", space_candidates: ["configured"] };
    expect((await post(socket, own, "/v1/ingress", auth)).status).toBe(200);
    const foreign = { ...structuredClone(event), id: "ev_explicits01", key: "explicit-space", space_candidates: ["explicit"] };
    const refused = await post(socket, foreign, "/v1/ingress", auth);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("may only file into configured");
    // No key at all is no way in, not even on the local socket.
    expect((await post(socket, withoutSpace, "/v1/ingress")).status).toBe(401);
  });
});

describe("Source adapter ingress", () => {
  test("POST /v1/in/gitlab verifies the source secret and adapts the payload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-source-http-"));
    paths.push(dir);
    writeFileSync(join(dir, "sources.json"), JSON.stringify({
      connections: { gitlab: { adapter: "gitlab", token_env: "COLLIE_TEST_GITLAB_TOKEN" } },
      sources: { gitlab: { connection: "gitlab", space_map: { "olap/miergo": "spf57" } } },
    }));
    process.env.COLLIE_TEST_GITLAB_TOKEN = "secret";
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const payload = {
      object_kind: "merge_request",
      project: { path_with_namespace: "olap/miergo", web_url: "https://git.n.xiaomi.com/olap/miergo" },
      object_attributes: { iid: 169, title: "ALTER operator/clientId", url: "https://git.n.xiaomi.com/olap/miergo/-/merge_requests/169", action: "update" },
    };
    const wrong = await post(socket, payload, "/v1/in/gitlab", { "x-gitlab-token": "guess", "x-gitlab-event-uuid": "uuid-1" });
    expect(wrong.status).toBe(401);
    const response = await post(socket, payload, "/v1/in/gitlab", { "x-gitlab-token": "secret", "x-gitlab-event-uuid": "uuid-1" });
    expect(response.status).toBe(200);
    expect(response.body.event).toMatchObject({ source: "gitlab", object: { kind: "mr", id: "mr!169" } });
    expect(response.body.event.space_candidates).toEqual(["spf57"]);
  });

  test("GET /v1/events/:id returns event and Decision history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-event-status-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const socket = join(dir, "service.sock");
    const server = startAnswerServer(service, socket);
    servers.push(server);
    if (!server.listening) await once(server, "listening");
    const app = await service.createApp({ name: "test", space: "collie" });
    const accepted = await post(socket, event, "/v1/ingress", { authorization: `Bearer ${app.key}` });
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
