import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { CollieService } from "../service/main.ts";
import { startApiServer } from "../service/answer-server.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const root = new URL("..", import.meta.url).pathname;
const python = Bun.which("python3") ?? "python3";
const paths: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  while (servers.length) servers.pop()!.close();
  while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "collie-e2e-intake-"));
  paths.push(dir);
  return dir;
}

/** The one HTTP API the CLI talks to, and an app key it may use. */
async function serve(service: CollieService, dir: string): Promise<{ dir: string; key: string }> {
  const api = startApiServer(service, 0, "127.0.0.1");
  servers.push(api);
  if (!api.listening) await new Promise<void>((resolve) => api.once("listening", () => resolve()));
  const port = (api.address() as any).port;
  writeFileSync(join(dir, "api.json"), JSON.stringify({ host: "127.0.0.1", port }));
  const app = await service.createApp({ name: "native-e2e", space: "system-weaver" });
  return { dir, key: app.key };
}

function nativeIntake(running: { dir: string; key: string }, envelope: unknown): Promise<{ code: number; stdout: string; stderr: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
  const child = Bun.spawn([
      python, join(root, "bin", "collie"), "intake", "event",
      "--state-dir", running.dir, "--token", running.key, "--file", "-",
    ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write(JSON.stringify(envelope));
    child.stdin.end();
    Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]).then(([stdout, stderr, code]) => resolve({ code, stdout, stderr }), reject);
  return promise;
}

describe("Collie native client e2e", () => {
  test("collie intake event posts to the HTTP ingress API with an app key and returns a CoordinatorResult", async () => {
    const dir = scratch();
    const service = new CollieService({
      stateDir: dir, configDir: dir, ruleset, agent: { run: async () => [] },
      decide: () => ({ decision: { why: "e2e intake needs no execution", actions: [{ kind: "noop", risk_tags: [] }],
        run: { kind: "build", task_ref: null } }, request: null, message: null }),
    });
    const running = await serve(service, dir);
    const result = await nativeIntake(running, {
      native_id: "native-e2e-1", event: "merge_request.approved", occurred_at: "2026-11-19T12:00:00+00:00",
      source: "gitlab", subject: "group/collie!1",
      revision: { kind: "updated_at", value: "2026-11-19T12:00:00+00:00" },
      payload: { object_attributes: { iid: 1 } },
    });
    expect(result.code).toBe(0);
    const response = JSON.parse(result.stdout);
    expect(response.status).toBe("accepted");
    expect(response.event).toMatchObject({
      source: "gitlab", key: "group/collie!1@2026-11-19T12:00:00+00:00", type: "merge_request.approved",
      object: { kind: "none", id: "group/collie!1" }, space_candidates: ["system-weaver"],
    });
    expect(response.results).toHaveLength(1);
    expect(response.results[0].decision).toMatchObject({ why: "e2e intake needs no execution" });
    expect(response.results[0].decision).not.toHaveProperty("state");
    expect(service.ledger.events).toHaveLength(1);
    expect(service.ledger.decisions).toHaveLength(1);

    // The same object at the same version, redelivered under a new delivery id, is a duplicate.
    const again = await nativeIntake(running, {
      native_id: "native-e2e-2", event: "merge_request.approved", occurred_at: "2026-11-19T12:00:00+00:00",
      source: "gitlab", subject: "group/collie!1",
      revision: { kind: "updated_at", value: "2026-11-19T12:00:00+00:00" },
      payload: { object_attributes: { iid: 1 } },
    });
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout).status).toBe("duplicate");
    expect(service.ledger.events).toHaveLength(1);
    expect(service.ledger.decisions).toHaveLength(1);
  });

  test("native client targets a project and spawns against its folder", async () => {
    const dir = scratch();
    const project = join(dir, "projects", "collie");
    mkdirSync(project, { recursive: true });
    // Collie checks the directory it is told to spawn in: a Task runs in a git repository.
    mkdirSync(join(project, ".git"), { recursive: true });
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      if (args[0] !== "list") calls.push([...args]);
      if (args[0] === "add") return { ref: "COLL-1" };
      if (args[0] === "start" || args[0] === "release") return { ok: true };
      if (args[0] === "list") return [];
      return {
        ref: "COLL-1", state: "ready", started_at: 1_763_664_030_000, ready_at: 1_763_666_480_000,
        evidence: { summary: "done", details: "- review", commits: { list: [["abc1234", "x"]] }, proof: { id: "proof-e2e", title: "proof" } },
      };
    };
    const service = new CollieService({
      stateDir: dir, configDir: dir, ruleset, agent: { run },
      workspaces: { "system-weaver": { folder: dir } },
      decide: (job) => job.message.type === "task.ready" ? ({
        decision: { why: "ready proof awaits human acceptance", actions: [{ kind: "noop", risk_tags: [] }],
          run: { kind: "review", task_ref: "COLL-1" } }, request: null, message: null,
      }) : ({
        decision: { why: "review collie", repodir: project, actions: [{ kind: "spawn_task", risk_tags: [],
          spawn: { title: "review collie", brief_ref: "/tmp/brief.md", base: "current", access: "read", repodir: project, acceptance: ["评论已发出"], proof_required: ["commit:*"] } }],
          run: { kind: "review", task_ref: null } }, request: null, message: null,
      }),
    });
    const running = await serve(service, dir);
    const result = await nativeIntake(running, {
      native_id: "native-e2e-project", event: "merge_request.approved", occurred_at: "2026-11-19T12:00:00+00:00",
      source: "gitlab", subject: "group/collie!2",
      revision: { kind: "updated_at", value: "2026-11-19T12:00:00+00:00" },
      payload: {},
    });
    expect(result.code).toBe(0);
    const response = JSON.parse(result.stdout);
    const add = calls.find((call) => call[0] === "add")!;
    expect(add[add.indexOf("--folder") + 1]).toBe(project);
    expect(response.results[0].decision.run.task_ref).toBe("COLL-1");
    expect(response.results[0].decision).not.toHaveProperty("settled");
    expect(calls.map((call) => call[0])).toEqual(["add", "start", "show", "release"]);
    expect(service.ledger.receipts[0].task.id).toBe("COLL-1");
  });
});
