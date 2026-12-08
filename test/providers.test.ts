import { describe, expect, test } from "bun:test";
import { providers, providerFor } from "../service/providers/index.ts";

describe("providers", () => {
  const gl = { provider: "gitlab", api_base_url: "https://git.example/api/v4" };
  const gh = { provider: "github", api_base_url: "https://api.github.com" };
  const since = "2026-01-01T00:00:00Z";

  test("each system names its own list URL, headers and whitelist", () => {
    // GitLab: encoded project path, the state as GitLab spells it, the token in private-token.
    expect(providers.gitlab.listUrl(gl, "olap/miergo", "merge_request", "opened", since))
      .toBe("https://git.example/api/v4/projects/olap%2Fmiergo/merge_requests?state=opened&updated_after=2026-01-01T00%3A00%3A00Z&order_by=updated_at&sort=desc&per_page=50");
    expect(providers.gitlab.listUrl(gl, "olap/miergo", "issue", "closed", since)).toContain("/issues?state=closed");
    expect(providers.gitlab.headers("glpat-x")["private-token"]).toBe("glpat-x");

    // GitHub: open not opened, comments come from the repository's issue comments list.
    expect(providers.github.listUrl(gh, "olap/miergo", "merge_request", "opened", since))
      .toContain("/repos/olap/miergo/pulls?state=open");
    expect(providers.github.listUrl(gh, "olap/miergo", "note", "opened", since))
      .toContain("/repos/olap/miergo/issues/comments?since=");
    expect(providers.github.headers("ghp-x").authorization).toBe("Bearer ghp-x");
  });

  test("a new system is one file and one line in the registry", () => {
    expect(providerFor("gitlab").name).toBe("gitlab");
    expect(providerFor("github").name).toBe("github");
    expect(providerFor("something-else").name).toBe("gitlab");
    expect(providers.gitlab.kinds.note).toBe(true);
    expect(providers.github.kinds.note).toBe(true);
  });
});
