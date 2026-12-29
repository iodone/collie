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
