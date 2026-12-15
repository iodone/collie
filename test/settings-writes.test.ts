// What the settings page writes: one setting at one layer, read back as the scope that was
// written; a null value deletes the key so it inherits again; a copy pushed from another machine
// and another machine's Space are refused. And the snapshot the page falls back to.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server } from "node:net";
import { CollieService } from "../service/main.ts";
import { startAnswerServer } from "../service/answer-server.ts";

const REPO = resolve(import.meta.dir, "..");
const base = mkdtempSync(join(tmpdir(), "collie-settings-writes-"));
const configDir = join(base, "config");
const settingsFile = join(configDir, "settings.json");
const coordinatorFile = join(configDir, "coordinator.json");
const socket = join(base, "service.sock");
let server: Server;

beforeAll(async () => {
  const ruleset = await Bun.file(join(REPO, "protocol/fixtures/ruleset.json")).json();
  const service = new CollieService({
    stateDir: join(base, "state"), configDir, ruleset, workspaces: { sp1: { folder: "/srv/shop" } },
    coordinator: { settingsPath: coordinatorFile },
  });
  writeFileSync(settingsFile, `${JSON.stringify({ here: "local", spaces: { sp1: { folder: "/srv/shop" } } }, null, 2)}\n`);
  server = startAnswerServer(service, socket);
  await new Promise((ready) => server.once("listening", ready));
});

afterAll(() => {
  server?.close();
  rmSync(base, { recursive: true, force: true });
});

async function write(body: Record<string, unknown>): Promise<{ status: number; json: any }> {
  const response = await fetch("http://localhost/settings/workspace/write", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), unix: socket,
  } as any);
  return { status: response.status, json: await response.json() };
}

const settings = (): any => JSON.parse(readFileSync(settingsFile, "utf8"));

describe("one setting at one layer", () => {
  test("a task key, a notify key, a policy and a role runner; each read back as written", async () => {
    const task = await write({ layer: "everywhere", kind: "task", key: "max_running", value: 4 });
    expect(task.status).toBe(200);
    expect(task.json.tasks.max_running).toEqual({ value: 4, source: "everywhere", own: true });
    expect(settings().everywhere.tasks).toEqual({ max_running: 4 });

    const notify = await write({ layer: "everywhere", kind: "notify", key: "level", value: "urgent" });
    expect(notify.json.notify.level).toEqual({ value: "urgent", source: "everywhere", own: true });

    const policy = await write({ layer: "everywhere", kind: "policy", value: "Be careful." });
    expect(policy.json.policy).toMatchObject({ value: "Be careful.", own: true, own_text: "Be careful." });
    // An empty text deletes the standing instructions.
    const cleared = await write({ layer: "everywhere", kind: "policy", value: "" });
    expect(cleared.json.policy.own).toBe(false);
    expect(settings().everywhere.policy).toBeUndefined();

    const role = await write({ layer: "everywhere", kind: "role", role: "driver", key: "model", value: "gpt-5" });
    expect(role.status).toBe(200);
    expect(settings().everywhere.roles.driver).toEqual({ model: "gpt-5" });

    // A null value deletes the key, so the field inherits again.
    const deleted = await write({ layer: "everywhere", kind: "task", key: "max_running", value: null });
    expect(deleted.json.tasks.max_running).toMatchObject({ source: "default", own: false });
    expect(settings().everywhere.tasks).toBeUndefined();
  });

  test("a Space's own layer, and a machine's", async () => {
    const space = await write({ layer: "space", space: "sp1", kind: "task", key: "base", value: "space-main" });
    expect(space.json.scope).toBe("space");
    expect(space.json.tasks.base).toEqual({ value: "space-main", source: "space", own: true });
    expect(settings().spaces.sp1.tasks).toEqual({ base: "space-main" });

    // The machine scope is read back as that machine: the page names it with the layer.
    const machine = await write({ layer: "machine", machine: "local", kind: "machine", key: "start_memory", value: 70 });
    expect(machine.json.scope).toBe("machine");
    expect(machine.json.limits.start_memory).toEqual({ value: 70, source: "machine", own: true });
    expect(settings().machines.local.machine).toEqual({ start_memory: 70 });
  });

  test("the Coordinator's own file, and the ingress file, are written by their own owners", async () => {
    const coordinator = await write({ layer: "everywhere", file: "coordinator", key: "model", value: "gpt-5-codex" });
    expect(coordinator.status).toBe(200);
    expect(JSON.parse(readFileSync(coordinatorFile, "utf8")).everywhere.coordinator).toMatchObject({ model: "gpt-5-codex" });

    const ingress = await write({ kind: "ingress", source: "collie", value: { connection: "github", repos: ["iodone/collie"] } });
    expect(ingress.status).toBe(200);
    expect(JSON.parse(readFileSync(join(configDir, "sources.json"), "utf8")).sources.collie).toEqual({ connection: "github", repos: ["iodone/collie"] });
  });

  test("what it refuses, and what it says", async () => {
    expect((await write({ layer: "nowhere", kind: "task", key: "base", value: "x" })).json.error).toBe("unknown layer: nowhere");
    expect((await write({ layer: "everywhere", kind: "colour", key: "base", value: "x" })).json.error).toBe("unknown setting kind: colour");
    expect((await write({ layer: "everywhere", kind: "task", key: "nonsense", value: 1 })).json.error).toBe("unknown task setting: nonsense");
    expect((await write({ layer: "everywhere", kind: "task", key: "base", value: "x", machine: "vm-2" })).json.error)
      .toBe("vm-2 is another machine: its settings are changed where its window is.");
    expect((await write({ layer: "everywhere", file: "coordinator", kind: "task", value: "x" })).json.error).toBe("a coordinator setting needs a key");

    // A copy pushed from the machine whose window sets it is changed there, not here.
    writeFileSync(settingsFile, `${JSON.stringify({ here: "local", pushed_from: "vm-2" }, null, 2)}\n`);
    expect((await write({ layer: "everywhere", kind: "task", key: "base", value: "x" })).json.error)
      .toContain("a copy pushed from the machine whose window sets them");
    writeFileSync(settingsFile, `${JSON.stringify({ here: "local", spaces: { sp1: { folder: "/srv/shop" } } }, null, 2)}\n`);
  });
});

describe("the snapshot the page falls back to", () => {
  test("every scope, the machines, the collaboration, the ingress, the last write and the cap", async () => {
    await write({ layer: "everywhere", kind: "task", key: "max_running", value: 4 });
    const response = await fetch("http://localhost/settings/snapshot", { unix: socket } as any);
    expect(response.status).toBe(200);
    const snapshot = await response.json();
    expect(Object.keys(snapshot)).toEqual(["at", "workspace", "machines", "collaboration", "ingress", "last_write", "policy"]);
    expect(snapshot.workspace.everywhere.tasks.max_running).toEqual({ value: 4, source: "everywhere", own: true });
    // A Space that sets nothing still has values in force.
    expect(snapshot.workspace.sp1.tasks.max_running).toEqual({ value: 4, source: "everywhere", own: false });
    expect(snapshot.machines.scope).toBe("everywhere");
    // The Coordinator's own file was written above; the role runners are the catalog's.
    expect(snapshot.collaboration.pushed_from).toBeNull();
    expect(snapshot.collaboration.coordinator).toMatchObject({ own: true, source: "everywhere", value: { model: "gpt-5-codex" } });
    expect(Object.keys(snapshot.collaboration.roles).sort()).toEqual(["coordinator", "driver", "reviewer", "verifier"]);
    expect(snapshot.collaboration.roles.driver).toEqual({ own: false, source: "default", value: {} });
    expect(snapshot.ingress.sources.collie).toMatchObject({ connection: "github" });
    expect(snapshot.last_write).toMatchObject({ ok: true, keys: ["max_running"] });
    expect(snapshot.policy).toEqual({ max: 2000 });
    // The file is what a window that cannot run the CLI reads.
    expect(JSON.parse(readFileSync(join(base, "state", "settings-snapshot.json"), "utf8")).policy).toEqual({ max: 2000 });
  });
});
