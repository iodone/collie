import { credentialOf, type ConnectionConfig } from "./ingress-config.ts";

/**
 * What the page shows about a connection and about a repository: whether the vault holds the
 * token, whether the API answers, and who it says you are. Nothing here ever returns a token.
 */
export type Check = { ok: boolean; error?: string; who?: string; at: string };
export type ConnectionCheck = { vault: boolean; api?: Check; at: string };

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean; status: number; statusText: string; json: () => Promise<unknown>;
}>;

/** A check is part of a page's read: a provider that does not answer says so instead of holding it. */
const CHECK_TIMEOUT_MS = 8_000;

function base(connection: ConnectionConfig): string {
  const value = String(connection.api_base_url ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(value)) throw new Error(`connection api_base_url must be an http(s) URL, got ${value || "nothing"}`);
  return value;
}

function headersFor(connection: ConnectionConfig, token: string): Record<string, string> {
  return connection.provider === "github"
    ? { authorization: `Bearer ${token}`, accept: "application/json" }
    : { "private-token": token, accept: "application/json" };
}

/** The vault entry and one authenticated call: is there a token, and does the API take it? */
export async function checkConnection(connection: ConnectionConfig, now: Date, fetchFn: FetchLike = fetch as never): Promise<ConnectionCheck> {
  const at = now.toISOString();
  const token = credentialOf(connection);
  if (!token) return { vault: false, at };
  try {
    const response = await fetchFn(`${base(connection)}/user`, { headers: headersFor(connection, token), signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    if (!response.ok) return { vault: true, api: { ok: false, error: `${response.status} ${response.statusText}`, at }, at };
    const body = await response.json() as { username?: string; login?: string };
    return { vault: true, api: { ok: true, who: String(body?.username ?? body?.login ?? ""), at }, at };
  } catch (error) {
    return { vault: true, api: { ok: false, error: error instanceof Error ? error.message : String(error), at }, at };
  }
}

/** A token that has not been saved yet: one call, so a bad token never replaces a good one. */
export async function validateToken(connection: ConnectionConfig, token: string, now: Date, fetchFn: FetchLike = fetch as never): Promise<Check> {
  const at = now.toISOString();
  try {
    const response = await fetchFn(`${base(connection)}/user`, { headers: headersFor(connection, token), signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    if (!response.ok) return { ok: false, error: `${response.status} ${response.statusText}`, at };
    const body = await response.json() as { username?: string; login?: string };
    return { ok: true, who: String(body?.username ?? body?.login ?? ""), at };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), at };
  }
}

/** Does this repository exist on the connection's provider, and may this token read it? */
export async function checkRepo(connection: ConnectionConfig, repo: string, now: Date, fetchFn: FetchLike = fetch as never): Promise<Check> {
  const at = now.toISOString();
  const token = credentialOf(connection);
  if (!token) return { ok: false, error: "no token in the vault", at };
  const url = connection.provider === "github"
    ? `${base(connection)}/repos/${repo}`
    : `${base(connection)}/projects/${encodeURIComponent(repo)}`;
  try {
    const response = await fetchFn(url, { headers: headersFor(connection, token), signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    if (response.ok) return { ok: true, at };
    return { ok: false, error: response.status === 404 ? "404 not found" : `${response.status} ${response.statusText}`, at };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), at };
  }
}
