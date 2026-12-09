import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * One name in Collie's secret vault. The vault is written by `collie secret` and by chat's ask
 * card; the service only reads it, so a token never has to appear in a configuration file.
 */
export function vaultSecret(name: string | undefined): string | null {
  if (!name) return null;
  const home = process.env.COLLIE_SECRETS_HOME?.trim() || join(homedir(), ".local", "share", "collie", "secrets");
  const path = join(home, "vault.json");
  if (!existsSync(path)) return null;
  const data = JSON.parse(readFileSync(path, "utf8"));
  const value = data?.secrets?.[name];
  return typeof value === "string" && value ? value : null;
}
