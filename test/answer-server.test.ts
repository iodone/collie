import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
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

async function get(base: string, path: string): Promise<any> {
  const response = await fetch(`${base}${path}`);
  return { status: response.status, body: await response.json() };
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

    const coordinatorResult = { decision: null, request: null, message: "Chat only" };
    const resultPath = join(dir, "coordinator-result.json");
    writeFileSync(resultPath, JSON.stringify(coordinatorResult));
    const committed = await run([
      "decision", "commit", "--state-dir", dir, "--space", "collie", "--repodir", "/repo/collie",
      "--file", resultPath, "--turn-id", "turn-commit",
    ]);
    expect(committed).toEqual({ committed: {
      space: "collie", repodir: "/repo/collie", result: coordinatorResult, turn_id: "turn-commit",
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
  });

  test("old Decision and Card routes are not registered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-old-routes-"));
    paths.push(dir);
    // No methods are needed because every legacy route must be rejected first.
    const { base, server } = await serveApi({ stateDir: dir } as unknown as CollieService);
    servers.push(server);
    for (const path of ["/decision", "/decision/run", "/decision/archive", "/answer"]) {
      expect((await post(base, {}, path)).status).toBe(404);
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
    const { base, server } = await serveApi(service);
    servers.push(server);
    const response = await post(base, { space: "collie", result: { decision: null, request: null, message: "hello" } }, "/coordinator/result");
    expect(response).toEqual({ status: 400, body: { error: "coordinator invocation failed" } });
  });
});

describe("The one door", () => {
  test("the API answers the ingress contract, and it still asks for a key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-surface-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const { base, server } = await serveApi(service);
    servers.push(server);
    expect((await get(base, "/health")).status).toBe(200);
    // A local command route answers on the same door the clients use (a ticket needs a body)…
    expect((await post(base, {}, "/ticket")).status).toBe(400);
    // …and the ingress contract is still the one route that asks for an app key.
    expect((await post(base, {}, "/v1/ingress")).status).toBe(401);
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

  test("POST /v1/ingress accepts and dispatches a Collie Event", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const { base, server } = await serveApi(service);
    servers.push(server);
    const app = await service.createApp({ name: "test", space: "collie" });

    const response = await post(base, eventIn(dir), "/v1/ingress", { authorization: `Bearer ${app.key}` });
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
    const { base, server } = await serveApi(service);
    servers.push(server);

    const retried = await post(base, { message: "msg_source" }, "/coordinator/retry");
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
  test("GET /health reports the running service", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-health-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const { base, server } = await serveApi(service);
    servers.push(server);

    const response = await get(base, "/health");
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
    const { base, server } = await serveApi(service);
    servers.push(server);
    const response = await get(base, "/inbox");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ decisions: [], task_groups: [], receipts: [], decision_history: [] });
  });
});
