// One name in Collie's secret vault: the file `collie secret` and chat's ask card write, read here
// so a token never has to appear in a configuration file. Same file, same shape
// ({version, secrets: {NAME: {value, why, at}}}), same lock and same owner-only modes as the CLI:
// a value kept through the service is usable by `collie secret run`, and the other way round.

import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dlopen, FFIType } from "bun:ffi";

/** Names are environment variables: what `collie secret` lists. */
export const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

type Entry = { value: string; why?: string; at?: number };
type Vault = { version?: number; secrets: Record<string, Entry> } & Record<string, any>;

// The vault is flocked while it is read and written, as the CLI does: without it two writers
// could each read the vault and the second save would drop the first one's secret.
const LOCK_EX = 2;
const LOCK_UN = 8;
let flock: ((fd: number, operation: number) => number) | null = null;
try {
  flock = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  }).symbols.flock;
} catch {
  flock = null;
}

export const vaultDir = (): string => process.env.COLLIE_SECRETS_HOME?.trim() || join(homedir(), ".local", "share", "collie", "secrets");
export const vaultPath = (): string => join(vaultDir(), "vault.json");

const isObject = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** The vault as it stands: a missing file is an empty vault, one that cannot be read is an error. */
function load(): Vault {
  const path = vaultPath();
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { version: 1, secrets: {} };
    throw new Error(`The vault (${path}) isn't valid JSON; fix or move it first.`);
  }
  if (!isObject(data) || !isObject(data.secrets)) throw new Error(`The vault (${path}) isn't a Collie vault.`);
  return data as Vault;
}

function save(data: Vault): void {
  mkdirSync(vaultDir(), { recursive: true, mode: 0o700 });
  chmodSync(vaultDir(), 0o700);
  const path = vaultPath();
  const secrets: Record<string, Entry> = {};
  for (const key of Object.keys(data.secrets).sort()) secrets[key] = data.secrets[key];
  const payload: Record<string, any> = { version: data.version ?? 1, secrets };
  for (const [key, value] of Object.entries(data)) if (key !== "version" && key !== "secrets") payload[key] = value;
  const temporary = `${path}.${process.pid}.tmp`;
  // Inside the lock, a file by this name is what an earlier run of this process left behind.
  if (existsSync(temporary)) unlinkSync(temporary);
  const fd = openSync(temporary, "wx", 0o600);
  writeSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
  closeSync(fd);
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

function locked<T>(body: () => T): T {
  mkdirSync(vaultDir(), { recursive: true, mode: 0o700 });
  const path = `${vaultPath()}.lock`;
  const handle = openSync(path, "a");
  chmodSync(path, 0o600);
  flock?.(handle, LOCK_EX);
  try {
    return body();
  } finally {
    flock?.(handle, LOCK_UN);
    closeSync(handle);
  }
}

/** The value kept under a name, or null when the vault has none — or cannot be read at all. */
export function vaultSecret(name: string | undefined): string | null {
  if (!name) return null;
  let data: Vault;
  try { data = load(); } catch { return null; }
  // `collie secret` and chat's ask card keep `{value, why, at}`; a vault written by an older
  // service may hold the value as a bare string. Both are read; this module only writes the former.
  const entry = data.secrets[name];
  if (typeof entry === "string") return entry || null;
  return isObject(entry) && typeof entry.value === "string" && entry.value ? entry.value : null;
}

/** Keep a value under a name: the whole vault is locked, read and written back, so no other name,
 *  no `why` and no key this does not know is dropped. */
export function keepSecret(name: string, value: string, why?: string, now = Date.now()): void {
  locked(() => {
    const data = load();
    const entry: Entry = { ...(isObject(data.secrets[name]) ? data.secrets[name] : {}), value, at: now };
    if (why !== undefined) entry.why = why;
    data.secrets[name] = entry;
    save(data);
  });
}
