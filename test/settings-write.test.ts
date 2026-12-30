// The Settings page's writes, against the real service: what a save answers with, and what a
// partial update keeps. Every one of these was a defect a person hit in the window.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { loadIngressConfig } from "../service/ingress-config.ts";
import { DEFAULT_POLICY } from "../service/settings.ts";

const event = await Bun.file(new URL("../protocol/fixtures/input.json", import.meta.url)).json();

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
    await service.writeSecret({ name: "GITLAB_TOKEN", value: "tok", connection: "gitlab" });
    // No tick, no sleep: the answer already carries the check the page is about to read.
    const snapshot = service.settingsSnapshot();
    expect(snapshot.ingress.checks.connections.gitlab).toMatchObject({
      vault: true, api: { ok: true, who: "someone" },
    });
  });

  test("a partial connection update keeps what it does not name", async () => {
    const { dir, service } = serviceWith({
      gitlab: { provider: "gitlab", api_base_url: "https://git.example/api/v4", token_ref: "GITLAB_TOKEN", enabled: true },
    });
    await service.writeWorkspaceSetting({
      kind: "ingress", connection: "gitlab",
      value: { provider: "gitlab", api_base_url: "https://other.example/api/v4", enabled: true },
    });
    const stored = loadIngressConfig(dir).connections.gitlab;
    expect(stored.api_base_url).toBe("https://other.example/api/v4");
    // The page sends the fields it changed; dropping token_ref would strand the token in the vault.
    expect(stored.token_ref).toBe("GITLAB_TOKEN");
  });

  test("a token for a connection that does not exist is refused", async () => {
    const { service } = serviceWith({});
    // The page writes the connection first for this reason: the vault entry names it.
    await expect(service.writeSecret({ name: "GITLAB_TOKEN", value: "tok", connection: "gitlab" }))
      .rejects.toThrow("no connection gitlab");
  });

  test("a connection without a token reports the vault, not the API", async () => {
    const { service } = serviceWith({
      gitlab: { provider: "gitlab", api_base_url: "https://git.example/api/v4", token_ref: "GITLAB_TOKEN", enabled: true },
    });
    await service.refreshChecks(true);
    await service.refreshSettingsSnapshot();
    // The token_ref names an entry that is not in the vault: the page must be able to say so.
    expect(service.settingsSnapshot().ingress.checks.connections.gitlab).toMatchObject({ vault: false });
  });

  test("a source's since and paused are written, validated and cleared", async () => {
    const { dir, service } = serviceWith({});
    await service.writeWorkspaceSetting({
      kind: "ingress", source: "miergo-mrs",
      value: { connection: "gitlab", repos: ["olap/miergo"], since: "2026-12-01T00:00:00Z", paused: true },
    });
    expect(loadIngressConfig(dir).sources["miergo-mrs"]).toMatchObject({
      repos: ["olap/miergo"], since: "2026-12-01T00:00:00Z", paused: true,
    });

    // A partial update keeps since and paused when it does not name them.
    await service.writeWorkspaceSetting({ kind: "ingress", source: "miergo-mrs", value: { space: "sp1" } });
    expect(loadIngressConfig(dir).sources["miergo-mrs"]).toMatchObject({
      since: "2026-12-01T00:00:00Z", paused: true, space: "sp1",
    });

    await expect(service.writeWorkspaceSetting({ kind: "ingress", source: "miergo-mrs", value: { since: "yesterday" } }))
      .rejects.toThrow("since must be an ISO timestamp");
    await expect(service.writeWorkspaceSetting({ kind: "ingress", source: "miergo-mrs", value: { paused: "yes" } }))
      .rejects.toThrow("paused must be true or false");

    await service.writeWorkspaceSetting({ kind: "ingress", source: "miergo-mrs", value: { since: null, paused: false } });
    const cleared = loadIngressConfig(dir).sources["miergo-mrs"];
    expect(cleared.since).toBeUndefined();
    expect(cleared.paused).toBe(false);
    expect(cleared.repos).toEqual(["olap/miergo"]);
  });
});

describe("Standing instructions", () => {
  test("Everywhere is the standard; a Space's own replaces it, and Reset goes back a layer", async () => {
    const { service } = serviceWith({});
    // The first start filled Everywhere with Collie's own policy, and offers it as what Reset puts back.
    expect(service.workspaceSettings().policy).toMatchObject({ value: DEFAULT_POLICY, source: "everywhere", own: true, preset: DEFAULT_POLICY });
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
    expect(service.workspaceSettings().policy).toMatchObject({ value: "", source: "default", own: false });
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
    expect(service.settingsSnapshot().workspace.sp1.policy).toMatchObject({ own: false, own_text: "", value: DEFAULT_POLICY, source: "everywhere" });
  });

  test("the cap is the Case's: over it is refused, at it is kept", async () => {
    const { service } = serviceWith({});
    await expect(service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: "x".repeat(2001) }))
      .rejects.toThrow("at most 2000 characters");
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: "x".repeat(2000) });
    expect(service.workspaceSettings().policy.value).toHaveLength(2000);
  });

});

describe("Runner writes", () => {
  test("switching a CLI drops an effort the new CLI cannot run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-settings-write-"));
    paths.push(dir);
    const assistantPath = join(dir, "assistant.json");
    const service = new CollieService({
      stateDir: dir, configDir: dir, ruleset, agent: { run: async () => [] },
      assistant: { settingsPath: assistantPath },
    });
    await service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "cli", value: "omp" });
    await service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "effort", value: "persistent" });
    await service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "cli", value: "pi" });
    expect(JSON.parse(readFileSync(assistantPath, "utf8")).everywhere.assistant).toEqual({ cli: "pi" });
    await expect(service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "effort", value: "auto" }))
      .rejects.toThrow("invalid effort");

    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "role", role: "reviewer", key: "agent", value: "omp" });
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "role", role: "reviewer", key: "effort", value: "persistent" });
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "role", role: "reviewer", key: "agent", value: "pi" });
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).everywhere.roles.reviewer).toEqual({ agent: "pi" });
    await expect(service.writeWorkspaceSetting({ layer: "everywhere", kind: "role", role: "reviewer", key: "effort", value: "auto" }))
      .rejects.toThrow("effort");
    await expect(service.writeWorkspaceSetting({ layer: "everywhere", kind: "role", role: "reviewer", key: "agent", value: "other" }))
      .rejects.toThrow("agent must be");
  });

  test("a CLI switch in one layer leaves an effort another layer set alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-settings-write-"));
    paths.push(dir);
    const assistantPath = join(dir, "assistant.json");
    const service = new CollieService({
      stateDir: dir, configDir: dir, ruleset, agent: { run: async () => [] },
      assistant: { settingsPath: assistantPath },
    });
    await service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "cli", value: "omp" });
    await service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "effort", value: "persistent" });
    await service.writeWorkspaceSetting({ file: "assistant", layer: "space", space: "s1", kind: "assistant", key: "cli", value: "pi" });
    const assistant = JSON.parse(readFileSync(assistantPath, "utf8"));
    expect(assistant.everywhere.assistant).toEqual({ cli: "omp", effort: "persistent" });
    expect(assistant.spaces.s1.assistant).toEqual({ cli: "pi" });
    // The Space's own effort is validated against its resolved CLI; Everywhere keeps its own.
    await expect(service.writeWorkspaceSetting({ file: "assistant", layer: "space", space: "s1", kind: "assistant", key: "effort", value: "persistent" }))
      .rejects.toThrow("effort");
    await service.writeWorkspaceSetting({ file: "assistant", layer: "space", space: "s1", kind: "assistant", key: "effort", value: "off" });
    await service.writeWorkspaceSetting({ file: "assistant", layer: "everywhere", kind: "assistant", key: "effort", value: "auto" });
    expect(JSON.parse(readFileSync(assistantPath, "utf8")).everywhere.assistant).toEqual({ cli: "omp", effort: "auto" });

    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "role", role: "reviewer", key: "agent", value: "codex" });
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "role", role: "reviewer", key: "effort", value: "ultra" });
    await service.writeWorkspaceSetting({ layer: "space", space: "s1", kind: "role", role: "reviewer", key: "agent", value: "omp" });
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    expect(settings.everywhere.roles.reviewer).toEqual({ agent: "codex", effort: "ultra" });
    expect(settings.spaces.s1.roles.reviewer).toEqual({ agent: "omp" });
    await service.writeWorkspaceSetting({ layer: "space", space: "s1", kind: "role", role: "reviewer", key: "agent", value: "pi" });
    await expect(service.writeWorkspaceSetting({ layer: "space", space: "s1", kind: "role", role: "reviewer", key: "effort", value: "ultra" }))
      .rejects.toThrow("effort");
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "role", role: "reviewer", key: "effort", value: "high" });
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).everywhere.roles.reviewer).toEqual({ agent: "codex", effort: "high" });
  });

  test("clearing an incompatible effort only touches the layer the agent was set in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-settings-write-"));
    paths.push(dir);
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: async () => [] } });
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "role", role: "reviewer", key: "agent", value: "omp" });
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "role", role: "reviewer", key: "effort", value: "persistent" });
    await service.writeWorkspaceSetting({ layer: "space", space: "s1", kind: "role", role: "reviewer", key: "agent", value: "omp" });
    await service.writeWorkspaceSetting({ layer: "space", space: "s1", kind: "role", role: "reviewer", key: "effort", value: "persistent" });
    await service.writeWorkspaceSetting({ layer: "space", space: "s1", kind: "role", role: "reviewer", key: "agent", value: "pi" });
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    expect(settings.everywhere.roles.reviewer).toEqual({ agent: "omp", effort: "persistent" });
    expect(settings.spaces.s1.roles.reviewer).toEqual({ agent: "pi" });
  });
});
