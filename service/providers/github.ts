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
  listUrl(connection, repo, kind, state, since, _until) {
    const base = baseUrl(connection);
    if (kind === "note") {
      const query = new URLSearchParams({ since, sort: "updated", direction: "desc", per_page: "50" });
      return `${base}/repos/${repo}/issues/comments?${query}`;
    }
    const path = kind === "merge_request" ? "pulls" : "issues";
    // GitHub's issues list filters by since; pulls have no since/until bound, so the poll loop
    // pages the newest-first list and applies the window locally.
    const query = new URLSearchParams({
      state: state === "opened" ? "open" : state, sort: "updated", direction: "desc", per_page: "50",
      ...(kind === "issue" ? { since } : {}),
    });
    return `${base}/repos/${repo}/${path}?${query}`;
  },
  headers(token) {
    return { authorization: `Bearer ${token}`, accept: "application/json" };
  },
  read(item) {
    return {
      iid: item.number ?? item.iid ?? item.id, url: item.html_url ?? item.web_url ?? "", created_at: item.created_at, updated_at: item.updated_at,
      title: item.title ?? item.body, source_branch: item.head?.ref ?? null, target_branch: item.base?.ref ?? null,
      description: item.body ?? "",
    };
  },
  facts(item) {
    // A list the payload does not carry is `null` (this system cannot know it), never `[]`.
    const names = (list: unknown): string[] | null =>
      Array.isArray(list) ? list.map((person: any) => String(person?.login ?? person?.name ?? "")).filter(Boolean) : null;
    return {
      state: typeof item.state === "string" ? item.state : null,
      author: typeof item.user?.login === "string" ? item.user.login : null,
      labels: (Array.isArray(item.labels) ? item.labels : [])
        .map((label: any) => String(typeof label === "string" ? label : label?.name ?? "")).filter(Boolean).sort(),
      draft: typeof item.draft === "boolean" ? item.draft : null,
      assignees: names(item.assignees),
      reviewers: names(item.requested_reviewers),
      milestone: typeof item.milestone?.title === "string" ? item.milestone.title : null,
      merge_status: typeof item.mergeable_state === "string" ? item.mergeable_state
        : typeof item.merge_state_status === "string" ? item.merge_state_status : null,
    };
  },
};
