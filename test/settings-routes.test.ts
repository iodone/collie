// What the settings page reads through the service: one scope's task-store keys, notifications and
// policy, each with the value in force, the layer it came from and whether the scope sets it itself.
// The page never reads settings.json; this is the route it asks.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server } from "node:net";
import { CollieService } from "../service/main.ts";
import { startAnswerServer } from "../service/answer-server.ts";

const REPO = resolve(import.meta.dir, "..");
const state = mkdtempSync(join(tmpdir(), "collie-settings-routes-"));
const settingsFile = join(state, "settings.json");
const socket = join(state, "service.sock");
const calls: string[] = [];
let server: Server;

const SETTINGS = {
  here: "local",
  everywhere: { tasks: { max_running: 3, base: "main" }, notify: { level: "urgent" }, policy: "Be careful." },
  machines: { local: { machine: { start_memory: "2g" } } },
  spaces: { sp1: { folder: "/srv/shop", tasks: { base: "space-main" } } },
};

beforeAll(async () => {
  writeFileSync(settingsFile, JSON.stringify(SETTINGS));
  const ruleset = await Bun.file(join(REPO, "protocol/fixtures/ruleset.json")).json();
  const service = new CollieService({
    stateDir: state, ruleset, configDir: join(state, "config"), workspaces: {}, settingsPath: settingsFile,
    // Nothing here may reach for a runtime: the answer is the file, read and resolved.
    runtime: { run: async (file) => { calls.push(file); return "{}"; } },
  });
  server = startAnswerServer(service, socket);
  await new Promise((ready) => server.once("listening", ready));
});

afterAll(() => {
  server?.close();
  rmSync(state, { recursive: true, force: true });
});

async function route(query = ""): Promise<any> {
  return await get(`/settings/workspace${query}`);
}

async function get(path: string): Promise<any> {
  const response = await fetch(`http://localhost${path}`, { unix: socket } as any);
  expect(response.status).toBe(200);
  return await response.json();
}

describe("what one scope runs on", () => {
  test("Everywhere: the value in force, the layer it came from, and whether it sets it itself", async () => {
    const view = await route();
    expect(view.scope).toBe("everywhere");
    expect(view.space).toBeNull();
    expect(view.machine).toBe("local");
    expect(view.pushed_from).toBeNull();
    expect(view.tasks.max_running).toEqual({ value: 3, source: "everywhere", own: true });
    expect(view.tasks.base).toEqual({ value: "main", source: "everywhere", own: true });
    expect(view.tasks.start_notes).toEqual({ value: "", source: "default", own: false });
    expect(view.notify).toEqual({
      level: { value: "urgent", source: "everywhere", own: true },
      alerts: { value: true, source: "default", own: false },
    });
    expect(view.policy.value).toBe("Be careful.");
    expect(view.policy.own).toBe(true);
    expect(view.policy.own_text).toBe("Be careful.");
    expect(view.policy.preset).toContain("才建 Task");
    // It is the file, read and resolved: nothing was run to answer it.
    expect(calls).toEqual([]);
  });

  test("a Space: what it sets itself, and what it inherits", async () => {
    const view = await route("?space=sp1");
    expect(view.scope).toBe("space");
    expect(view.space).toBe("sp1");
    expect(view.tasks.base).toEqual({ value: "space-main", source: "space", own: true });
    expect(view.tasks.max_running).toEqual({ value: 3, source: "everywhere", own: false });
    // A Space that sets no policy inherits it, and its editor holds nothing.
    expect(view.policy).toMatchObject({ value: "Be careful.", source: "everywhere", own: false, own_text: "" });
    const missing = await route("?space=nope");
    expect(missing.tasks.base).toEqual({ value: "main", source: "everywhere", own: false });
  });
});

describe("one machine's limits and health", () => {
  test("Everywhere's machine keys, the machine's own on top, and the health read here", async () => {
    const view = await get("/settings/machines");
    expect(view.scope).toBe("everywhere");
    expect(view.machine).toBeNull();
    expect(view.limits.start_memory).toEqual({ value: "2g", source: "machine", own: false });
    expect(view.limits.start_disk).toEqual({ value: 90, source: "default", own: false });
    // Read in this process, not by running the vendored module: nothing went through the runtime.
    expect(calls).toEqual([]);
    expect(view.health).toMatchObject({ cores: expect.any(Number), memory: expect.any(Number), disk: expect.any(Number) });
    expect(Array.isArray(view.health.disks)).toBe(true);

    const mine = await get("/settings/machines?machine=local");
    expect(mine.scope).toBe("machine");
    expect(mine.limits.start_memory).toEqual({ value: "2g", source: "machine", own: true });
    expect(mine.limits.low_priority).toEqual({ value: true, source: "default", own: false });

    // Health is read once a half minute: the second answer is the first.
    expect(mine.health.at).toBe(view.health.at);
  });
});
