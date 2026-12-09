import type { ConnectionConfig } from "../ingress-config.ts";
import type { Provider } from "./types.ts";

function baseUrl(connection: ConnectionConfig): string {
  const value = String(connection.api_base_url ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(value)) throw new Error(`connection api_base_url must be an http(s) URL, got ${value || "nothing"}`);
  return value;
}

/** GitLab: merge requests, issues, and the notes on either. */
export const gitlab: Provider = {
  name: "gitlab",
  kinds: { merge_request: true, issue: true, note: true },
  states: { opened: true, closed: true, all: true },
  listUrl(connection, repo, kind, state, since) {
    // Notes sit under one object, so the list call names the object kind as well.
    const path = kind === "note" ? "merge_requests" : kind === "merge_request" ? "merge_requests" : "issues";
    const query = new URLSearchParams({ state, updated_after: since, order_by: "updated_at", sort: "desc", per_page: "50" });
    return `${baseUrl(connection)}/projects/${encodeURIComponent(repo)}/${path}?${query}`;
  },
  headers(token) {
    return { "private-token": token, accept: "application/json" };
  },
  read(item) {
    return { iid: item.iid ?? item.id, url: item.web_url ?? "", created_at: item.created_at, updated_at: item.updated_at, title: item.title ?? item.body };
  },
  expandNotes(connection, repo, item) {
    return `${baseUrl(connection)}/projects/${encodeURIComponent(repo)}/merge_requests/${item.iid}/notes`;
  },
};
