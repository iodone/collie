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
  listUrl(connection, repo, kind, state, since, until) {
    // Notes sit under one object, so the list call names the object kind as well.
    const path = kind === "note" ? "merge_requests" : kind === "merge_request" ? "merge_requests" : "issues";
    const query = new URLSearchParams({
      state, updated_after: since, ...(until ? { updated_before: until } : {}),
      order_by: "updated_at", sort: "desc", per_page: "50",
    });
    return `${baseUrl(connection)}/projects/${encodeURIComponent(repo)}/${path}?${query}`;
  },
  headers(token) {
    return { "private-token": token, accept: "application/json" };
  },
  read(item) {
    // A note carries no `web_url` on every GitLab version; the comment's own page is `html_url`.
    return {
      iid: item.iid ?? item.id, url: item.web_url ?? item.html_url ?? "", created_at: item.created_at, updated_at: item.updated_at,
      title: item.title ?? item.body, source_branch: item.source_branch ?? null, target_branch: item.target_branch ?? null,
      description: item.description ?? "",
    };
  },
  facts(item) {
    // A list the payload does not carry is `null` (this system cannot know it), never `[]`.
    const names = (list: unknown): string[] | null =>
      Array.isArray(list) ? list.map((person: any) => String(person?.username ?? person?.name ?? "")).filter(Boolean) : null;
    return {
      state: typeof item.state === "string" ? item.state : null,
      author: typeof item.author?.username === "string" ? item.author.username : null,
      labels: (Array.isArray(item.labels) ? item.labels : []).map(String).sort(),
      draft: typeof item.draft === "boolean" ? item.draft : null,
      assignees: names(item.assignees),
      reviewers: names(item.reviewers),
      milestone: typeof item.milestone?.title === "string" ? item.milestone.title : null,
      merge_status: typeof item.detailed_merge_status === "string" ? item.detailed_merge_status
        : typeof item.merge_status === "string" ? item.merge_status : null,
    };
  },
  expandNotes(connection, repo, item) {
    return `${baseUrl(connection)}/projects/${encodeURIComponent(repo)}/merge_requests/${item.iid}/notes`;
  },
};
