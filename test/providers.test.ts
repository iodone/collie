import { describe, expect, test } from "bun:test";
import { providers, providerFor } from "../service/providers/index.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = () => mkdtempSync(join(tmpdir(), "collie-providers-"));

describe("providers", () => {
  const gl = { provider: "gitlab", api_base_url: "https://git.example/api/v4" };
  const gh = { provider: "github", api_base_url: "https://api.github.com" };
  const since = "2026-01-01T00:00:00Z";

  test("each system names its own list URL, headers and whitelist", () => {
    // GitLab: encoded project path, the state as GitLab spells it, the token in private-token.
    expect(providers.gitlab.listUrl(gl, "olap/miergo", "merge_request", "opened", since))
      .toBe("https://git.example/api/v4/projects/olap%2Fmiergo/merge_requests?state=opened&updated_after=2026-01-01T00%3A00%3A00Z&order_by=updated_at&sort=desc&per_page=50");
    expect(providers.gitlab.listUrl(gl, "olap/miergo", "merge_request", "opened", since, "2026-01-02T00:00:00Z"))
      .toContain("updated_before=2026-01-02T00%3A00%3A00Z");
    expect(providers.gitlab.listUrl(gl, "olap/miergo", "issue", "closed", since)).toContain("/issues?state=closed");
    expect(providers.gitlab.headers("glpat-x")["private-token"]).toBe("glpat-x");

    // GitHub: open not opened, comments come from the repository's issue comments list.
    expect(providers.github.listUrl(gh, "olap/miergo", "merge_request", "opened", since))
      .toContain("/repos/olap/miergo/pulls?state=open");
    expect(providers.github.listUrl(gh, "olap/miergo", "issue", "closed", since))
      .toContain(`since=${encodeURIComponent(since)}`);
    expect(providers.github.listUrl(gh, "olap/miergo", "note", "opened", since))
      .toContain("/repos/olap/miergo/issues/comments?since=");
    expect(providers.github.headers("ghp-x").authorization).toBe("Bearer ghp-x");
  });

  test("each system maps an item to the same canonical facts", () => {
    // GitLab names people by username and reports labels as strings.
    expect(providers.gitlab.facts({
      state: "opened", author: { username: "someone" }, labels: ["b", "a"], draft: false,
      assignees: [{ username: "mi" }], reviewers: [{ username: "you" }],
      milestone: { title: "M1" }, detailed_merge_status: "can_be_merged",
    })).toEqual({
      state: "opened", author: "someone", labels: ["a", "b"], draft: false,
      assignees: ["mi"], reviewers: ["you"], milestone: "M1", merge_status: "can_be_merged",
    });
    // GitHub names people by login, labels are objects, reviewers are requested reviewers, and an
    // issue has no draft at all — which is `null`, not `false`.
    expect(providers.github.facts({
      state: "open", user: { login: "mi" }, labels: [{ name: "bug" }], draft: true,
      assignees: [{ login: "you" }], requested_reviewers: [{ login: "them" }],
      milestone: { title: "M2" }, mergeable_state: "clean",
    })).toEqual({
      state: "open", author: "mi", labels: ["bug"], draft: true,
      assignees: ["you"], reviewers: ["them"], milestone: "M2", merge_status: "clean",
    });
    expect(providers.github.facts({ state: "open", user: { login: "mi" } })).toMatchObject({
      labels: [], draft: null, assignees: null, reviewers: null, milestone: null, merge_status: null,
    });
  });

  test("a new system is one file and one line in the registry", () => {
    expect(providerFor("gitlab").name).toBe("gitlab");
    expect(providerFor("github").name).toBe("github");
    expect(providerFor("something-else").name).toBe("gitlab");
    expect(providers.gitlab.kinds.note).toBe(true);
    expect(providers.github.kinds.note).toBe(true);
  });
});

describe("notes", () => {
  const gl = { provider: "gitlab", api_base_url: "https://git.example/api/v4" };

  test("a comment is an Event keyed by its own id and revision", async () => {
    const { buildEvent } = await import("../service/poll.ts");
    const dir = scratch();
    const connection = { provider: "github", api_base_url: "https://api.github.com" };
    const source = { space: "sp1" };
    const comment = {
      id: 42, body: "please rebase", updated_at: "2026-01-01T00:00:00Z",
      html_url: "https://github.com/olap/miergo/pull/7#issuecomment-42",
      user: { login: "mi" },
    };
    const built = buildEvent({
      connection, source, repo: "olap/miergo", kind: "note", item: comment,
      stateDir: dir, now: "2026-01-01T00:00:00Z", provider: "github",
    });
    expect("event" in built).toBe(true);
    const event = (built as any).event;
    expect(event.object.kind).toBe("note");
    expect(event.object.id).toBe("olap/miergo#note:42");
    expect(event.key).toBe("olap/miergo#note:42@2026-01-01T00:00:00Z");
    expect(event.type).toBe("note.updated");
    expect(event.title).toBe("please rebase");
    expect(event.space_candidates).toEqual(["sp1"]);
  });

  test("GitLab expands a merge request into its notes; GitHub needs no expansion", () => {
    expect(providers.gitlab.expandNotes).toBeDefined();
    expect(providers.gitlab.expandNotes!(gl, "olap/miergo", { iid: 7 }))
      .toBe("https://git.example/api/v4/projects/olap%2Fmiergo/merge_requests/7/notes");
    expect(providers.github.expandNotes).toBeUndefined();
  });
});
