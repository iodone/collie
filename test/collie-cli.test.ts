// bin/collie against a running service: the commands an agent and the person call every day reach
// the service on its socket and print what it answers.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server } from "node:net";
import { CollieService } from "../service/main.ts";
import { serveApi } from "./support/api.ts";

const REPO = resolve(import.meta.dir, "..");
const CLI = join(REPO, "bin", "collie");
const base = mkdtempSync(join(tmpdir(), "collie-cli-"));
const state = join(base, "root", ".local", "state", "collie");
const folder = join(base, "project");
let server: Server;
let apiUrl = "";

/** What the service asked Herdr for, and what Herdr answered: no real terminal is involved. */
const hcCalls: string[][] = [];
const fakeHc = async (file: string, args: string[]): Promise<string> => {
  if (file !== "hc") return "{}";
  hcCalls.push([...args]);
  if (args[0] === "ls") return JSON.stringify({ terminals: [] });
  if (args[0] === "get") return JSON.stringify({ state: "live", address: args[1], labels: {} });
  return "{}";
};

beforeAll(async () => {
  // The service's fallback runs its CLI where an install puts it; here that is this checkout's.
  process.env.COLLIE_CLI = join(REPO, "bin", "collie");
  mkdirSync(state, { recursive: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "README.md"), "a project\n");
  const ruleset = await Bun.file(join(REPO, "protocol/fixtures/ruleset.json")).json();
  // The service answers task commands from its own store, as an install's does.
  const service = new CollieService({
    stateDir: state, ruleset, configDir: join(base, "config"), workspaces: {},
    taskStore: { dir: join(base, "tasks") },
    runtime: { run: fakeHc },
  });
  ({ base: apiUrl, server } = await serveApi(service));
});

afterAll(() => {
  delete process.env.COLLIE_CLI;
  server?.close();
  rmSync(base, { recursive: true, force: true });
});

async function cli(args: string[], cwd = folder, env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd, env: { ...process.env, HOME: join(base, "root"), XDG_CACHE_HOME: join(base, "cache"), COLLIE_API_URL: apiUrl, ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { code, out, err };
}

describe("collie, the command line", () => {
  test("task goes to the service, with this folder", async () => {
    const result = await cli(["task", "--root", join(base, "root"), "list", "--json"]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toBeTypeOf("object");
  });

  test("an edit round-trips through the service", async () => {
    const root = join(base, "root");
    const added = await cli(["task", "--root", root, "add", "Prepare release", "--prompt", "Prepare",
      "--folder", folder, "--space", "collie", "--json"]);
    expect(added.err).toBe("");
    const ref = JSON.parse(added.out).ref as string;
    expect(ref).toBeTruthy();

    const edited = await cli(["task", "--root", root, "edit", ref, "--prompt", "Updated brief", "--folder", folder, "--json"]);
    expect(edited.err).toBe("");
    expect(edited.code).toBe(0);

    const shown = await cli(["task", "--root", root, "show", ref, "--folder", folder, "--json"]);
    expect(JSON.parse(shown.out).prompt).toBe("Updated brief");
  });

  test("a task verb the protocol does not list is refused", async () => {
    const result = await cli(["task", "--root", join(base, "root"), "nonsense"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("collie task supports only");
  });

  test("a state export is text to grep and diff", async () => {
    const root = join(base, "root");
    const dump = await cli(["service", "export", "--root", root]);
    expect(dump.err).toBe("");
    expect(dump.code).toBe(0);
    // One field a line, every object's keys in order: two dumps of one state diff to nothing.
    expect(dump.out).toContain('\n  "facts": [');
    const tables = JSON.parse(dump.out) as Record<string, unknown[]>;
    expect(Object.keys(tables)).toEqual([...Object.keys(tables)].sort());
    expect(tables.facts.length).toBeGreaterThan(0);

    // Two dumps of one state diff to nothing.
    expect((await cli(["service", "export", "--root", root])).out).toBe(dump.out);
  });

  test("status, roles and the service's own health", async () => {
    const status = await cli(["service", "status", "--root", join(base, "root")]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ service: { running: true } });

    const roles = await cli(["role", "list", "--root", join(base, "root")]);
    expect(roles.code).toBe(0);
    expect(JSON.parse(roles.out)).toBeTypeOf("object");

    const health = await cli(["service", "health", "--root", join(base, "root")]);
    expect(health.code).toBe(0);
    expect(JSON.parse(health.out)).toMatchObject({ ok: true });
  });

  test("a item reaches the service, and its own refusal comes back", async () => {
    const brief = join(base, "brief.md");
    writeFileSync(brief, "Ship the thing.\n");
    const result = await cli(["inbox", "create", "--root", join(base, "root"), "--space", "collie",
      "--title", "Ship it", "--brief", brief, "--kind", "build"], folder);
    // The service is the one that decides: this scratch install has no workspace for the space.
    expect(result.code).toBe(2);
    expect(result.err).toBe("error: no driver workspace configured for space collie\n");
  });

  test("a reply without a turn is refused before the service is asked", async () => {
    const result = await cli(["question", "answer", "--root", join(base, "root"), "--message", "hello"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("--turn-id");
  });

  test("artifact reads the store through the service", async () => {
    const result = await cli(["artifact", "--root", join(base, "root"), "list", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ artifacts: [] });
  });

  test("alert is the service's; secret is still its own entry", async () => {
    // The alert goes on the caller's own terminal, as `collie alert` always did.
    const alert = await cli(["alert", "send", "Deploy is down", "--body", "checks fail on main"], folder, { HC_TERMINAL_ID: "t1" });
    expect(alert.err).toBe("");
    expect(alert.code).toBe(0);
    expect(JSON.parse(alert.out)).toMatchObject({ title: "Deploy is down", body: "checks fail on main" });
    // The caller's own terminal, not whichever one the service happens to run in.
    const labelled = hcCalls.filter((call) => call[0] === "label");
    expect(labelled.at(-1)?.[1]).toBe("t1");

    const secret = await cli(["secret", "nonsense"]);
    expect(secret.code).not.toBe(0);
    expect(secret.err).toContain("collie secret supports only");
  });

  test("a polled reading answers unchanged until its content moves", async () => {
    const root = join(base, "root");
    const first = await cli(["inbox", "list", "--root", root, "--if-changed", ""]);
    expect(first.err).toBe("");
    expect(first.code).toBe(0);
    const inbox = JSON.parse(first.out) as { hash: string; data: Record<string, unknown> };
    expect(inbox.hash).toBeTypeOf("string");
    expect(inbox.data).toBeTypeOf("object");
    expect(JSON.parse((await cli(["inbox", "list", "--root", root, "--if-changed", inbox.hash])).out))
      .toEqual({ unchanged: true, hash: inbox.hash });

    // The task list, read the same way: a new task moves it, and the next poll settles again.
    const before = await cli(["task", "--root", root, "list", "--all", "--json", "--if-changed", ""]);
    expect(before.err).toBe("");
    const old = JSON.parse(before.out) as { hash: string; data: unknown[] };
    expect(Array.isArray(old.data)).toBe(true);
    expect(JSON.parse((await cli(["task", "--root", root, "list", "--all", "--json", "--if-changed", old.hash])).out))
      .toEqual({ unchanged: true, hash: old.hash });
    const added = await cli(["task", "--root", root, "add", "Poll me", "--prompt", "Poll", "--folder", folder, "--space", "collie", "--json"]);
    expect(added.code).toBe(0);
    const moved = JSON.parse((await cli(["task", "--root", root, "list", "--all", "--json", "--if-changed", old.hash])).out);
    expect(moved.unchanged).toBeUndefined();
    expect(moved.hash).not.toBe(old.hash);
    expect(JSON.stringify(moved.data)).toContain("Poll me");
    expect(JSON.parse((await cli(["task", "--root", root, "list", "--all", "--json", "--if-changed", moved.hash])).out))
      .toEqual({ unchanged: true, hash: moved.hash });
  });

  test("an unknown command is a usage error", async () => {
    const result = await cli(["nonsense"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("invalid choice");
  });

  test("source list shows each source's since and pause state", async () => {
    mkdirSync(join(base, "config"), { recursive: true });
    writeFileSync(join(base, "config", "sources.json"), JSON.stringify({
      connections: { gitlab: { provider: "gitlab", api_base_url: "https://git.example/api/v4", token_ref: "tok" } },
      sources: {
        "miergo-mrs": {
          connection: "gitlab", repos: ["olap/miergo"], kinds: ["merge_request"],
          since: "2026-12-01T00:00:00.000Z", paused: true,
        },
      },
    }));
    const result = await cli(["source", "list"]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).sources).toEqual([expect.objectContaining({
      name: "miergo-mrs", since: "2026-12-01T00:00:00.000Z", paused: true, backfill_pending: true,
    })]);
  });
});
