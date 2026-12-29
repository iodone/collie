import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { vaultSecret } from "./vault.ts";

type Json = Record<string, any>;

/** An external system Collie reads events from: which adapter, where it is, which credential opens it. */
export type ConnectionConfig = {
  adapter?: string;
  api_base_url?: string;
  token_ref?: string;
  enabled?: boolean;
};

/** What a source wants and what it refuses; a hit never reaches the Assistant. */
export type SourceRules = {
  labels?: string[];
  authors?: string[];
  assignees?: string[];
  draft?: boolean;
  bot?: boolean;
};

/** What to read on a connection, how often, and which Space each repository belongs to. */
export type SourceConfig = {
  connection?: string;
  kinds?: string[];
  repos?: string[];
  states?: string[];
  every?: string;
  /** Backfill window: only the first poll reads from here; the steady-state lookback follows. */
  since?: string;
  /** Paused sources are skipped by the automatic tick; an explicit poll still runs. */
  paused?: boolean;
  space?: string;
  space_map?: Record<string, string>;
  /** Declared, never inferred: where a repository this source reads lives on this machine. */
  repo_dirs?: Record<string, string>;
  include?: SourceRules;
  exclude?: SourceRules;
  enabled?: boolean;
};

/** Something that may post Collie Events. Only the key's hash is kept; the Space is the one it may file into. */
export type AppConfig = {
  key_sha256?: string;
  key_prefix?: string;
  space?: string;
  enabled?: boolean;
};

export type IngressConfig = {
  connections: Record<string, ConnectionConfig>;
  sources: Record<string, SourceConfig>;
  apps: Record<string, AppConfig>;
  /** How often every source is read: one pace for the machine, not a property of a repository. */
  poll: { every?: string };
};

export const APP_KEY_PATTERN = /^collie_sk_[A-Za-z0-9_-]{16,}$/;
export const keyHash = (key: string): string => createHash("sha256").update(key).digest("hex");

export const configPath = (configDir: string): string => join(configDir, "sources.json");

const asMap = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : {});

export function loadIngressConfig(configDir: string): IngressConfig {
  const path = configPath(configDir);
  if (!existsSync(path)) return { connections: {}, sources: {}, apps: {}, poll: {} };
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("sources.json must be an object");
  return {
    connections: asMap(raw.connections) as Record<string, ConnectionConfig>,
    sources: asMap(raw.sources) as Record<string, SourceConfig>,
    apps: asMap(raw.apps) as Record<string, AppConfig>,
    // One interval for every source: how often Collie reads is a machine-wide pace, not a
    // property of a repository.
    poll: { every: typeof raw.poll?.every === "string" ? raw.poll.every : undefined },
  };
}

/** A pull credential is a reference (vault) or an environment variable name; never a value in the file. */
export function credentialOf(value: { token_ref?: string; token_env?: string }): string {
  return vaultSecret(value.token_ref) ?? (value.token_env ? process.env[value.token_env] ?? "" : "");
}

/** Every POST /v1/ingress carries an app key; nothing is trusted for being local. */
export function appAuth(config: IngressConfig, authorization: string | undefined): { ok: boolean; app?: string } {
  const value = String(authorization ?? "");
  if (!value.startsWith("Bearer ")) return { ok: false };
  const key = value.slice(7).trim();
  if (!APP_KEY_PATTERN.test(key)) return { ok: false };
  const given = Buffer.from(keyHash(key), "hex");
  for (const [name, app] of Object.entries(config.apps)) {
    if (app.enabled === false || !app.key_sha256) continue;
    const wanted = Buffer.from(app.key_sha256, "hex");
    if (wanted.length === given.length && timingSafeEqual(wanted, given)) return { ok: true, app: name };
  }
  return { ok: false };
}
