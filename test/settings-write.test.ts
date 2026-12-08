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
