import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { vaultSecret } from "./vault.ts";

type Json = Record<string, any>;

/** An external system Collie reads events from: where it is and which credential opens it. */
export type ConnectionConfig = {
  provider?: string;
  api_base_url?: string;
  token_ref?: string;
  enabled?: boolean;
};

/** What to read on a connection, how often, and which Space each repository belongs to. */
export type SourceConfig = {
  connection?: string;
  kinds?: string[];
  repos?: string[];
  states?: string[];
  every?: string;
  space?: string;
  space_map?: Record<string, string>;
  enabled?: boolean;
};

/** A client that already speaks the Collie Event contract and posts to /v1/ingress. */
export type ClientConfig = {
  enabled?: boolean;
  token_ref?: string;
  token_env?: string;
  space?: string;
};

export type IngressConfig = {
  connections: Record<string, ConnectionConfig>;
  sources: Record<string, SourceConfig>;
  clients: Record<string, ClientConfig>;
};

export const configPath = (configDir: string): string => join(configDir, "sources.json");

const asMap = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : {});

export function loadIngressConfig(configDir: string): IngressConfig {
  const path = configPath(configDir);
  if (!existsSync(path)) return { connections: {}, sources: {}, clients: {} };
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("sources.json must be an object");
  return {
    connections: asMap(raw.connections) as Record<string, ConnectionConfig>,
    sources: asMap(raw.sources) as Record<string, SourceConfig>,
    clients: asMap(raw.clients) as Record<string, ClientConfig>,
  };
}

/** A credential is a reference (vault) or an environment variable name; never a value in the file. */
export function credentialOf(value: { token_ref?: string; token_env?: string }): string {
  return vaultSecret(value.token_ref) ?? (value.token_env ? process.env[value.token_env] ?? "" : "");
}

export function clientAuth(config: IngressConfig, authorization: string | undefined): { ok: boolean; client?: string } {
  const value = String(authorization ?? "");
  if (!value.startsWith("Bearer ")) return { ok: false };
  const given = Buffer.from(value.slice(7).trim());
  if (!given.length) return { ok: false };
  for (const [name, client] of Object.entries(config.clients)) {
    if (client.enabled === false) continue;
    const wanted = Buffer.from(credentialOf(client));
    if (wanted.length && wanted.length === given.length && timingSafeEqual(wanted, given)) return { ok: true, client: name };
  }
  return { ok: false };
}
