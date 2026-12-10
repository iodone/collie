// The Settings page's writes, against the real service: what a save answers with, and what a
// partial update keeps. Every one of these was a defect a person hit in the window.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { loadIngressConfig } from "../service/ingress-config.ts";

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
  test("Everywhere is the fallback and a Space's own replaces it whole", async () => {
    const { service } = serviceWith({});
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: "Only what is assigned to me." });
    expect(service.workspaceSettings()).toMatchObject({ policy: { value: "Only what is assigned to me.", source: "everywhere", own: true } });
    expect(service.workspaceSettings({ space: "sp1" }).policy).toMatchObject({ value: "Only what is assigned to me.", source: "everywhere", own: false });

    await service.writeWorkspaceSetting({ layer: "space", space: "sp1", kind: "policy", value: "Nothing here is mine." });
    expect(service.workspaceSettings({ space: "sp1" }).policy).toMatchObject({ value: "Nothing here is mine.", source: "space", own: true });
    // Two sets of instructions read as one would be two policies: the Space's own replaces it.
    expect(service.workspaceSettings().policy.value).toBe("Only what is assigned to me.");

    await service.writeWorkspaceSetting({ layer: "space", space: "sp1", kind: "policy", value: null });
    expect(service.workspaceSettings({ space: "sp1" }).policy).toMatchObject({ value: "Only what is assigned to me.", source: "everywhere", own: false });
  });

  test("a machine is not a layer for instructions, and the cap is the Case's", async () => {
    const { service } = serviceWith({});
    await expect(service.writeWorkspaceSetting({ layer: "machine", kind: "policy", value: "x" }))
      .rejects.toThrow("Everywhere or per Space");
    await expect(service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: "x".repeat(2001) }))
      .rejects.toThrow("at most 2000 characters");
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: "x".repeat(2000) });
    expect(service.workspaceSettings().policy.value).toHaveLength(2000);
  });

  test("what was judged lately reads Decisions, Requests and dismissals, newest first", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-judgments-"));
    paths.push(dir);
    writeFileSync(join(dir, "ledger.json"), JSON.stringify({ version: 1, entries: [
      { seq: 1, kind: "event", payload: { id: "ev_1", object: { kind: "issue", id: "olap/miergo#222" }, title: "修复日期表达式" } },
      { seq: 2, kind: "decision", payload: { id: "dc_1", space: "sp1", origin: "event", decided_by: "coordinator", decided_at: "2026-12-10T05:00:00.000Z", event_ref: "ev_1", why: "明确的修复 issue", actions: [], run: { kind: "build", task_ref: "SW-2" } } },
      { seq: 3, kind: "dismissal", payload: { id: "ds_1", space: "sp1", origin: "event", at: "2026-12-10T06:00:00.000Z", object: "issue:olap/miergo#223", title: "别人的 issue", reason: "source excludes assignee someone", decided_by: "source rules" } },
      { seq: 4, kind: "decision", payload: { id: "dc_2", space: "sp2", origin: "human", decided_by: "coordinator", decided_at: "2026-12-10T07:00:00.000Z", why: "另一空间的判断", actions: [], run: { kind: "build", task_ref: null } } },
    ] }));
    const service = new CollieService({ stateDir: dir, configDir: dir, ruleset, agent: { run: async () => [] } });
    const { judgments } = service.judgments({ space: "sp1" });
    expect(judgments.map((row: Record<string, unknown>) => [row.verdict, row.origin, row.object, row.title, row.why])).toEqual([
      ["dismissed", "event", "issue:olap/miergo#223", "别人的 issue", "source excludes assignee someone"],
      ["task", "event", { kind: "issue", id: "olap/miergo#222" }, "修复日期表达式", "明确的修复 issue"],
    ]);
    // A Space's own judgments only: the other Space's Decision is not in this list.
    expect(service.judgments({ space: "sp2" }).judgments[0]).toMatchObject({ verdict: "none", origin: "human" });
  });
});
