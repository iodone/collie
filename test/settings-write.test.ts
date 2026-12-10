// The Settings page's writes, against the real service: what a save answers with, and what a
// partial update keeps. Every one of these was a defect a person hit in the window.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { loadIngressConfig } from "../service/ingress-config.ts";
import { DEFAULT_POLICY } from "../service/settings.ts";

const event = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const paths: string[] = [];
const secretsHome = process.env.COLLIE_SECRETS_HOME;
afterEach(() => {
  while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true });
  if (secretsHome === undefined) delete process.env.COLLIE_SECRETS_HOME;
  else process.env.COLLIE_SECRETS_HOME = secretsHome;
});

/** A service whose connection check answers as a signed-in user, so nothing reaches the network. */
function serviceWith(connections: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "collie-settings-write-"));
  paths.push(dir);
  process.env.COLLIE_SECRETS_HOME = join(dir, "secrets");
  mkdirSync(join(dir, "secrets"), { recursive: true });
  writeFileSync(join(dir, "sources.json"), JSON.stringify({ connections, sources: {}, clients: {} }, null, 2));
  const service = new CollieService({
    stateDir: dir, configDir: dir, ruleset,
    agent: { run: async () => [] },
    check: {
      fetch: async () => new Response(JSON.stringify({ username: "someone" }), {
        status: 200, headers: { "content-type": "application/json" },
      }),
    },
  });
  return { dir, service };
}

describe("Settings writes", () => {
  test("a saved token is checked before the write answers", async () => {
    const { service } = serviceWith({
      gitlab: { provider: "gitlab", api_base_url: "https://git.example/api/v4", enabled: true },
    });
    await service.refreshSettingsSnapshot();
    await service.writeSecret({ name: "gitlab-token", value: "tok", connection: "gitlab" });
    // No tick, no sleep: the answer already carries the check the page is about to read.
    const snapshot = service.settingsSnapshot();
    expect(snapshot.ingress.checks.connections.gitlab).toMatchObject({
      vault: true, api: { ok: true, who: "someone" },
    });
  });

  test("a partial connection update keeps what it does not name", async () => {
    const { dir, service } = serviceWith({
      gitlab: { provider: "gitlab", api_base_url: "https://git.example/api/v4", token_ref: "gitlab-token", enabled: true },
    });
    await service.writeWorkspaceSetting({
      kind: "ingress", connection: "gitlab",
      value: { provider: "gitlab", api_base_url: "https://other.example/api/v4", enabled: true },
    });
    const stored = loadIngressConfig(dir).connections.gitlab;
    expect(stored.api_base_url).toBe("https://other.example/api/v4");
    // The page sends the fields it changed; dropping token_ref would strand the token in the vault.
    expect(stored.token_ref).toBe("gitlab-token");
  });

  test("a token for a connection that does not exist is refused", async () => {
    const { service } = serviceWith({});
    // The page writes the connection first for this reason: the vault entry names it.
    await expect(service.writeSecret({ name: "gitlab-token", value: "tok", connection: "gitlab" }))
      .rejects.toThrow("no connection gitlab");
  });

  test("a connection without a token reports the vault, not the API", async () => {
    const { service } = serviceWith({
      gitlab: { provider: "gitlab", api_base_url: "https://git.example/api/v4", token_ref: "gitlab-token", enabled: true },
    });
    await service.refreshChecks(true);
    await service.refreshSettingsSnapshot();
    // The token_ref names an entry that is not in the vault: the page must be able to say so.
    expect(service.settingsSnapshot().ingress.checks.connections.gitlab).toMatchObject({ vault: false });
  });
});

describe("Standing instructions", () => {
  test("Everywhere is the standard; a Space's own replaces it, and Reset goes back a layer", async () => {
    const { service } = serviceWith({});
    // Nothing set anywhere: Collie's own instruction is what is in force.
    expect(service.workspaceSettings().policy).toMatchObject({ value: DEFAULT_POLICY, source: "default", own: false });
    await expect(service.writeWorkspaceSetting({ layer: "machine", kind: "policy", value: "x" }))
      .rejects.toThrow("Everywhere or per Space");

    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: "只接指派给我的。" });
    expect(service.workspaceSettings().policy).toMatchObject({ value: "只接指派给我的。", source: "everywhere", own: true, own_text: "只接指派给我的。" });
    // A Space that sets nothing runs on Everywhere's words, and its own editor is empty.
    expect(service.workspaceSettings({ space: "sp1" }).policy).toMatchObject({ value: "只接指派给我的。", source: "everywhere", own: false, own_text: "" });

    await service.writeWorkspaceSetting({ layer: "space", space: "sp1", kind: "policy", value: "这里只做数据修复。" });
    expect(service.workspaceSettings({ space: "sp1" }).policy).toMatchObject({ value: "这里只做数据修复。", source: "space", own: true, own_text: "这里只做数据修复。" });
    // A Space's own replaces what it inherits: it is not read under Everywhere's words.
    expect(service.workspaceSettings().policy.value).toBe("只接指派给我的。");

    // Reset takes one layer off: the Space inherits again, and Everywhere's own Reset is Collie's.
    await service.writeWorkspaceSetting({ layer: "space", space: "sp1", kind: "policy", value: null });
    expect(service.workspaceSettings({ space: "sp1" }).policy).toMatchObject({ value: "只接指派给我的。", source: "everywhere", own: false });
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: null });
    expect(service.workspaceSettings().policy).toMatchObject({ value: DEFAULT_POLICY, source: "default", own: false });
  });

  test("a Space that sets nothing is still in the snapshot, with an empty editor of its own", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-policy-space-"));
    paths.push(dir);
    const service = new CollieService({
      stateDir: dir, configDir: dir, ruleset, agent: { run: async () => [] },
      workspaces: { sp1: { name: "One", folder: dir } },
    });
    await service.refreshSettingsSnapshot();
    // The registry knows it, settings.json does not: the page must still be able to show it.
    expect(service.settingsSnapshot().workspace.sp1.policy).toMatchObject({ own: false, own_text: "", value: DEFAULT_POLICY, source: "default" });
  });

  test("the cap is the Case's: over it is refused, at it is kept", async () => {
    const { service } = serviceWith({});
    await expect(service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: "x".repeat(2001) }))
      .rejects.toThrow("at most 2000 characters");
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: "x".repeat(2000) });
    expect(service.workspaceSettings().policy.value).toHaveLength(2000);
  });

  test("the Coordinator is told the instructions in force for the Space", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-policy-job-"));
    paths.push(dir);
    const jobs: Record<string, any>[] = [];
    const service = new CollieService({
      stateDir: dir, configDir: dir, ruleset, agent: { run: async () => [] },
      // An Event may not answer in prose: a dismissal is the one thing this stub may return.
      decide: (job) => { jobs.push(job); return { decision: null, request: null, message: null, dismissed: { reason: "not this Space's work" } }; },
    });
    // Three judgments need three objects: one lane, one judgment.
    const about = (iid: number) => ({
      ...event, id: `ev_000000${iid}`, key: `mr!${iid}@head_sha`,
      object: { ...event.object, id: `mr!${iid}` },
      merge: { ...event.merge, lane_key: `mr-review:mr:mr!${iid}`, object_key: `mr:mr!${iid}` },
    });
    await service.process(about(91));
    expect(jobs[0].snapshot.policy).toBe(DEFAULT_POLICY);

    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: "只接指派给我的。" });
    await service.process(about(92));
    expect(jobs[1].snapshot.policy).toBe("只接指派给我的。");

    await service.writeWorkspaceSetting({ layer: "space", space: "collie", kind: "policy", value: "这里只做数据修复。" });
    await service.process(about(93));
    expect(jobs[2].snapshot.policy).toBe("这里只做数据修复。");
  });
});
