import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { openStateDb } from "../plugins/state/db.ts";
import { readPassState } from "../plugins/state/pass-state.ts";
import { buildEvent } from "../service/poll.ts";

type Json = Record<string, any>;

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const event = await Bun.file(new URL("../protocol/fixtures/input.json", import.meta.url)).json();

const scratch = (): string => mkdtempSync(join(tmpdir(), "collie-relevance-"));
/** The FYI notices waiting to be told: the rows the Inbox takes. */
const fyi = (dir: string): Json[] => {
  const db = openStateDb(dir);
  try {
    return (db.query("SELECT data FROM notifications WHERE id LIKE 'fyi-%' ORDER BY id").all() as { data: string }[])
      .map((row) => JSON.parse(row.data) as Json);
  } finally { db.close(); }
};

/** The same object one version later: what an update of it looks like. */
const later = (at: string): Json => ({
  ...structuredClone(event),
  id: "ev_later0000000001",
  key: "mr!93@second_sha",
  revision: { kind: "git", value: "second_sha" },
  received_at: at,
});

function serviceFor(dir: string, decide: (job: Json) => Json, list: Json[] = []): CollieService {
  return new CollieService({
    stateDir: dir, ruleset,
    agent: { run: async (args: string[]) => (args[0] === "list" ? list : []) },
    workspaces: { collie: { folder: dir } },
    runtime: { run: async () => "{}" },
    decide,
  });
}

describe("what does not belong on the work surface", () => {
  test("a dismissed result closes the lane, spawns nothing, and is told once and counted", async () => {
    const dir = scratch();
    let clock = new Date("2026-11-13T10:00:00Z");
    try {
      const service = new CollieService({
        stateDir: dir, ruleset,
        agent: { run: async () => [] },
        workspaces: { collie: { folder: dir } },
        runtime: { run: async () => "{}" },
        now: () => clock,
        // The production shape: a Coordinator that answers with a dismissal and nothing else.
        coordinator: {
          settings: { everywhere: { coordinator: { cli: "codex" } } },
          run: async () => JSON.stringify({ decision: null, request: null, message: null, dismissed: { reason: "不是我们的仓库" } }),
        },
      });
      const [result] = await service.process(event);
      expect(result.dismissed).toEqual({ reason: "不是我们的仓库" });
      expect(result.decision).toBeNull();
      expect(service.ledger.decisions).toEqual([]);
      expect(fyi(dir)).toMatchObject([{ count: 1 }]);

      // The same object one version later, past the cooldown, is dismissed again and the same line
      // counts up instead of piling up.
      clock = new Date("2026-11-13T10:30:00Z");
      const [again] = await service.process(later("2026-11-13T10:30:00Z"));
      expect(again.dismissed).toBeTruthy();
      expect(fyi(dir)).toMatchObject([{ count: 2 }]);
      expect(fyi(dir)).toHaveLength(1);
      // The count is in the body a person actually reads.
      expect(fyi(dir)[0].body).toContain("2 次");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a source rule that excludes an object creates no Case at all", async () => {
    const dir = scratch();
    try {
      let asked = 0;
      const service = serviceFor(dir, () => { asked += 1; return { decision: null, request: null, message: null, dismissed: { reason: "x" } }; });
      const outcome = await service.handleEvent(
        { ...structuredClone(event), labels: ["skip"], author: "someone" },
        { exclude: { labels: ["skip"] } },
      );
      expect(outcome.status).toBe("dismissed");
      expect(asked).toBe(0);
      expect(service.ledger.decisions).toEqual([]);
      expect(service.ledger.requests).toEqual([]);
      expect(fyi(dir)).toMatchObject([{ count: 1 }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a source's declared rules refuse a fresh Message and its owed re-judgment alike, once per cooldown", async () => {
    const dir = scratch();
    try {
      let clock = new Date("2026-11-13T10:00:00Z");
      // The rules are declared where production reads them: sources.json, under the name the
      // source's Messages carry. Nothing is handed to the boundary.
      writeFileSync(join(dir, "sources.json"), JSON.stringify({ sources: { gitlab: { exclude: { labels: ["skip"] } } } }));
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset,
        agent: { run: async () => [] },
        workspaces: { collie: { folder: dir } },
        runtime: { run: async () => "{}" },
        now: () => clock,
        decide: () => { throw new Error("a refused Message is never judged"); },
      });
      const first = await service.handleEvent({ ...structuredClone(event), labels: ["skip"], author: "someone" });
      expect(first.status).toBe("dismissed");
      expect(fyi(dir)).toMatchObject([{ count: 1 }]);

      // Inside the cooldown the object's updates only coalesce: no second Case, no second line.
      clock = new Date("2026-11-13T10:02:00Z");
      const second = await service.handleEvent({ ...later("2026-11-13T10:02:00Z"), labels: ["skip"], author: "someone" });
      expect(second.status).toBe("merged");
      expect(fyi(dir)).toMatchObject([{ count: 1 }]);

      // Past it, the owed re-judgment is refused by the same rules and the same line counts up.
      clock = new Date("2026-11-13T10:10:00Z");
      expect((await service.tickTasks()).rejudged).toBe(1);
      expect(fyi(dir)).toMatchObject([{ count: 2 }]);
      expect(service.ledger.decisions).toEqual([]);
      expect(service.ledger.requests).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the same identity arriving again", () => {
  test("a body that differs is a duplicate, and the drift is told once and counted", async () => {
    const dir = scratch();
    try {
      const service = serviceFor(dir, () => ({
        decision: { why: "nothing to do", actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } },
        request: null, message: null,
      }));
      const first = await service.handleEvent(event);
      expect(first.status).toBe("accepted");
      // The same object at the same version, with a body that no longer matches the first one.
      const again = await service.handleEvent({ ...structuredClone(event), data_digest: `sha256:${"1".repeat(64)}` });
      expect(again.status).toBe("duplicate");
      expect(again.results).toEqual([]);
      // The first body is what was judged, and the drift is visible.
      expect(service.ledger.inputs[0].data_digest).toBe(event.data_digest);
      expect(fyi(dir)).toMatchObject([{ count: 1 }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("one re-judgment per object, not one per update", () => {
  test("updates inside the cooldown coalesce, and the tick owes one judgment", async () => {
    const dir = scratch();
    try {
      let asked = 0;
      let clock = new Date("2026-11-13T10:00:00Z");
      const service = new CollieService({
        stateDir: dir, ruleset,
        agent: { run: async (args: string[]) => (args[0] === "list" ? [] : []) },
        workspaces: { collie: { folder: dir } },
        runtime: { run: async () => "{}" },
        now: () => clock,
        decide: () => {
          asked += 1;
          return { decision: { why: "nothing to do", actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } }, request: null, message: null };
        },
      });
      const first = await service.handleEvent(event);
      expect(first.status).toBe("accepted");
      expect(asked).toBe(1);

      // Inside the cooldown: the lane was just judged, so updates only coalesce.
      clock = new Date("2026-11-13T10:02:00Z");
      const second = await service.handleEvent(later("2026-11-13T10:02:00Z"));
      expect(second.status).toBe("merged");
      clock = new Date("2026-11-13T10:04:00Z");
      const third = await service.handleEvent({
        ...later("2026-11-13T10:04:00Z"), id: "ev_later0000000002", key: "mr!93@third_sha",
        revision: { kind: "git", value: "third_sha" },
      });
      expect(third.status).toBe("merged");
      expect(asked).toBe(1);

      // Past the cooldown, one judgment covers every update that arrived meanwhile, and it sees
      // the latest version.
      clock = new Date("2026-11-13T10:06:00Z");
      const ticked = await service.tickTasks();
      expect(ticked.rejudged).toBe(1);
      expect(asked).toBe(2);
      expect(service.ingress.eventForLane("coordinator:mr:mr!93").revision.value).toBe("third_sha");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a lane with nothing owed is not re-judged by the tick", async () => {
    const dir = scratch();
    try {
      let asked = 0;
      const service = serviceFor(dir, () => {
        asked += 1;
        return { decision: { why: "nothing to do", actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } }, request: null, message: null };
      });
      await service.handleEvent(event);
      const ticked = await service.tickTasks();
      expect(ticked.rejudged).toBe(0);
      expect(asked).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("a repository's local directory is declared, never inferred", () => {
  test("repo_dirs puts the directory on the Message the source builds", async () => {
    const dir = scratch();
    const repo = join(dir, "miergo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    try {
      const built = buildEvent({
        connection: { provider: "gitlab", api_base_url: "https://git.example/api/v4" },
        source: { space_map: { "olap/miergo": "spf57" }, repo_dirs: { "olap/miergo": repo } },
        repo: "olap/miergo", kind: "merge_request",
        item: { iid: 187, title: "t", state: "opened", web_url: "https://git.example/olap/miergo/-/merge_requests/187", created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-07T11:38:58Z" },
        stateDir: dir, now: "2026-12-07T12:00:00Z", provider: "gitlab",
      });
      expect("event" in built && built.event.repodir).toBe(repo);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a source that declares no directory leaves it to the pipeline to ask", async () => {
    const dir = scratch();
    try {
      const built = buildEvent({
        connection: { provider: "gitlab", api_base_url: "https://git.example/api/v4" },
        source: { space_map: { "olap/miergo": "spf57" } },
        repo: "olap/miergo", kind: "merge_request",
        item: { iid: 187, title: "t", state: "opened", web_url: "https://git.example/olap/miergo/-/merge_requests/187", created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-07T11:38:58Z" },
        stateDir: dir, now: "2026-12-07T12:00:00Z", provider: "gitlab",
      });
      expect("event" in built && built.event.repodir).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
