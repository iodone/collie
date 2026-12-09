import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { buildEvent } from "../service/poll.ts";

type Json = Record<string, any>;

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const event = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();

const scratch = (): string => mkdtempSync(join(tmpdir(), "collie-relevance-"));
const fyi = (dir: string): Json[] =>
  readdirSync(join(dir, "notifications")).filter((name) => name.startsWith("fyi-"))
    .map((name) => JSON.parse(readFileSync(join(dir, "notifications", name), "utf8")));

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
    try {
      const service = serviceFor(dir, () => ({ decision: null, request: null, message: null, dismissed: { reason: "不是我们的仓库" } }));
      const [result] = await service.process(event);
      expect(result.dismissed).toEqual({ reason: "不是我们的仓库" });
      expect(result.decision).toBeNull();
      expect(service.ledger.decisions).toEqual([]);
      expect(fyi(dir)).toMatchObject([{ count: 1 }]);

      // The same object one version later is dismissed again, and the same line counts up.
      const [again] = await service.process(later("2026-11-13T10:30:00Z"));
      expect(again.dismissed).toBeTruthy();
      expect(fyi(dir)).toMatchObject([{ count: 2 }]);
      expect(fyi(dir)).toHaveLength(1);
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
      expect(service.ledger.cases).toEqual([]);
      expect(fyi(dir)).toMatchObject([{ count: 1 }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an update of an object an active Task covers refreshes the snapshot without waking the Coordinator", async () => {
    const dir = scratch();
    try {
      let asked = 0;
      const service = serviceFor(dir, () => { asked += 1; return { decision: { why: "x", actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } }, request: null, message: null }; },
        [{ folder: dir, tasks: [{ ref: "COLL-1", space: "collie", state: "running", folder: dir, started_at: Date.now() }] }]);
      service.ledger.append("decision", {
        id: "dc_cover000000001", key: "gitlab:mr!93@head_sha", space: "collie", origin: "event",
        why: "already working on it", decided_by: "coordinator", decided_at: "2026-11-13T09:00:00Z",
        occurrence: { object_key: "mr:mr!93", kind: "mr", round: 1, hops: 0 },
        actions: [], risk: { tags: [], requires_approval: false }, run: { kind: "build", task_ref: "COLL-1" },
      });
      const outcome = await service.handleEvent(later("2026-11-13T10:30:00Z"));
      expect(asked).toBe(0);
      expect(outcome.results).toEqual([]);
      expect(service.ledger.decisions).toHaveLength(1);
      // The lane still holds the latest version, so the Task's receipt sees what moved.
      expect(service.ingress.eventForLane("coordinator:mr:mr!93").revision.value).toBe("second_sha");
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
      expect(service.ledger.events[0].data_digest).toBe(event.data_digest);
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
