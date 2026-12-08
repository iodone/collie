import type { ConnectionConfig } from "../ingress-config.ts";
import type { Provider } from "./types.ts";

function baseUrl(connection: ConnectionConfig): string {
  const value = String(connection.api_base_url ?? "").trim().replace(/\/+$/, "") || "https://api.github.com";
  if (!/^https?:\/\//.test(value)) throw new Error(`connection api_base_url must be an http(s) URL, got ${value}`);
  return value;
}

/** GitHub: pulls, issues, and a repository's issue and pull comments (which are the same list). */
export const github: Provider = {
  name: "github",
  kinds: { merge_request: true, issue: true, note: true },
  states: { opened: true, closed: true, all: true },
  listUrl(connection, repo, kind, state, since) {
    const base = baseUrl(connection);
    if (kind === "note") {
      const query = new URLSearchParams({ since, sort: "updated", direction: "desc", per_page: "50" });
      return `${base}/repos/${repo}/issues/comments?${query}`;
    }
    const path = kind === "merge_request" ? "pulls" : "issues";
    const query = new URLSearchParams({ state: state === "opened" ? "open" : state, sort: "updated", direction: "desc", per_page: "50" });
    return `${base}/repos/${repo}/${path}?${query}`;
  },
  headers(token) {
    return { authorization: `Bearer ${token}`, accept: "application/json" };
  },
  read(item) {
    return { iid: item.number ?? item.iid ?? item.id, url: item.html_url ?? item.web_url ?? "", created_at: item.created_at, updated_at: item.updated_at, title: item.title ?? item.body };
  },
};
