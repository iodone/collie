import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { startApiServer } from "../service/answer-server.ts";

const eventFixture = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();
/** The fixture's body has to be a file inside the state directory: that is the contract. */
const eventIn = (dir: string): Record<string, any> => ({ ...structuredClone(eventFixture), data_ref: join(dir, "event-body.json") });
const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const emptyTaskStore = async () => ({ tasks: [] });
const paths: string[] = [];
const servers: any[] = [];
afterEach(() => {
  while (servers.length) servers.pop().close();
  while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true });
});

/** The one HTTP API, on a port the test picks. */
async function serveApi(service: CollieService): Promise<string> {
  const server = startApiServer(service, 0, "127.0.0.1");
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  return `http://127.0.0.1:${(server.address() as any).port}`;
}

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
    const base = await serveApi(service);
    writeFileSync(join(dir, "api.json"), JSON.stringify({ host: "127.0.0.1", port: Number(new URL(base).port) }));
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
    const base = await serveApi({ stateDir: dir } as unknown as CollieService);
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
    const base = await serveApi(service);
    const response = await post(base, { space: "collie", result: { decision: null, request: null, message: "hello" } }, "/coordinator/result");
    expect(response).toEqual({ status: 400, body: { error: "coordinator invocation failed" } });
  });
});

describe("Ingress API surface", () => {
  test("one HTTP API: command routes answer, events need an app key, unknown routes are 404", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-surface-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const base = await serveApi(service);

    expect((await get(base, "/health")).status).toBe(200);
    expect((await fetch(`${base}/nope`, { method: "POST", body: "{}" })).status).toBe(404);
    // No key, no event: nothing is trusted for being local.
    expect((await post(base, eventFixture, "/v1/ingress")).status).toBe(401);
    expect((await post(base, eventFixture, "/v1/ingress", { authorization: "Bearer nope" })).status).toBe(401);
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
    const base = await serveApi(service);
    const response = await post(base, { argv: ["list", "--all", "--json"] }, "/task");
    expect(response.status).toBe(200);
    // `list` answers the store groups the service filtered and annotated, not one bare result.
    expect(response.body).toEqual([{ tasks: [] }]);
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
  test("only /v1/ingress takes events, and only with a key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-surface-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const base = await serveApi(service);
    for (const path of ["/message", "/request", "/v1/in/gitlab"]) {
      expect((await post(base, { space: "collie", goal: "status?" }, path)).status).toBe(404);
    }
    expect((await post(base, eventFixture, "/v1/ingress")).status).toBe(401);
  });

  test("POST /v1/ingress accepts and dispatches a Collie Event for an app", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-ingress-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const app = await service.createApp({ name: "automation", space: eventFixture.space_candidates[0] });
    const base = await serveApi(service);

    const response = await post(base, eventIn(dir), "/v1/ingress", { authorization: `Bearer ${app.key}` });
    expect(response.status).toBe(200);
    expect(["accepted", "merged", "duplicate", "recorded"]).toContain(response.body.status);
    expect(response.body.event.source).toBe(eventFixture.source);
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
    const base = await serveApi(service);

    const retried = await post(base, { message: "msg_source" }, "/coordinator/retry");
    expect(retried).toEqual({ status: 200, body: { retried: "msg_source" } });
    const delivered = await post(base, { decisionId: "dc_authorized" }, "/deliver");
    expect(delivered).toEqual({ status: 200, body: { delivered: "dc_authorized" } });
  });

  test("an app files into its own Space, and only there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-app-space-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const app = await service.createApp({ name: "automation", space: "configured" });
    const base = await serveApi(service);

    const withoutSpace = eventIn(dir);
    delete withoutSpace.space_candidates;
    const response = await post(base, withoutSpace, "/v1/ingress", { authorization: `Bearer ${app.key}` });
    expect(response.status).toBe(200);
    expect(response.body.event.space_candidates).toEqual(["configured"]);

    const explicit = {
      ...eventIn(dir), id: "ev_explicits01", key: "mr!93@explicit-space",
      revision: { kind: "git", value: "explicit-space" }, space_candidates: ["explicit"],
    };
    const refused = await post(base, explicit, "/v1/ingress", { authorization: `Bearer ${app.key}` });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("may only file into configured");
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
    const base = await serveApi(service);
    const response = await post(base, { name: "miergo-mrs" }, "/source/poll");
    expect(response.status).toBe(200);
    expect(response.body.polled["miergo-mrs"]).toMatchObject({ events: 1, refused: 0, errors: [] });
    // A source is the unit that declares things, so it is also the dedupe namespace.
    expect(service.ledger.events[0]).toMatchObject({ source: "miergo-mrs", object: { kind: "mr", id: "olap/miergo!169" } });
    expect(service.ledger.events[0].space_candidates).toEqual(["spf57"]);
    if (previousVault === undefined) delete process.env.COLLIE_SECRETS_HOME; else process.env.COLLIE_SECRETS_HOME = previousVault;
  });

  test("what an app sent is recorded for the Push page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-app-activity-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const app = await service.createApp({ name: "automation", space: eventFixture.space_candidates[0] });
    const base = await serveApi(service);
    const response = await post(base, eventIn(dir), "/v1/ingress", { authorization: `Bearer ${app.key}` });
    expect(response.status).toBe(200);
    const activity = JSON.parse(readFileSync(join(dir, "ingress-activity.json"), "utf8"));
    expect(activity.clients.automation.counts.accepted).toBe(1);
    expect(activity.clients.automation.last_event_at).toBeTruthy();
    expect(activity.clients.automation.last_error).toBeNull();
    // The key itself is nowhere in the state: only its hash and prefix live in the config.
    expect(readFileSync(join(dir, "sources.json"), "utf8")).not.toContain(app.key);
  });

  test("GET /v1/events/:id returns event and Decision history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-event-status-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: emptyTaskStore } });
    const app = await service.createApp({ name: "automation", space: eventFixture.space_candidates[0] });
    const base = await serveApi(service);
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
    const base = await serveApi(service);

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
    const base = await serveApi(service);
    const response = await get(base, "/inbox");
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
    const base = await serveApi(service);

    const everywhere = await get(base, "/settings/workspace");
    expect(everywhere.status).toBe(200);
    expect(everywhere.body.scope).toBe("everywhere");
    expect(everywhere.body.tasks.max_running).toEqual({ value: 1, source: "everywhere", own: true });

    const written = await post(base, { layer: "space", space: "alpha", kind: "task", key: "base", value: "release" }, "/settings/workspace/write");
    expect(written.status).toBe(200);
    expect(written.body.tasks.base).toEqual({ value: "release", source: "space", own: true });

    const space = await get(base, "/settings/workspace?space=alpha");
    expect(space.body.scope).toBe("space");
    expect(space.body.tasks.base).toEqual({ value: "release", source: "space", own: true });

    const machines = await get(base, "/settings/machines");
    expect(machines.status).toBe(200);
    expect(machines.body.scope).toBe("everywhere");
    expect(machines.body.limits.start_memory).toEqual({ value: 80, source: "default", own: false });
    expect(machines.body.health).toMatchObject({ cpu: 5 });

    const refused = await post(base, { layer: "everywhere", kind: "task", key: "worktrees", value: false }, "/settings/workspace/write");
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("unknown task setting: worktrees");
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).everywhere.tasks.worktrees).toBeUndefined();
  });
});
