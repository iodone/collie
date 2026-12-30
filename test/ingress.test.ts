import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { openStateDb } from "../plugins/state/db.ts";
import { buildEvent, lookbackFor, parseEvery, pollSource, spaceFor } from "../service/poll.ts";
import { readPollState, rememberSightings, writePollState } from "../service/poll-state.ts";
import { providers } from "../service/providers/index.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const connection = { provider: "gitlab", api_base_url: "https://git.n.xiaomi.com/api/v4", token_ref: "gitlab-readonly" };
const source = {
  connection: "gitlab-internal", kinds: ["merge_request"], repos: ["olap/miergo"], states: ["opened"],
  every: "60s", space_map: { "olap/miergo": "spf57" },
};
const item = {
  iid: 187, title: "fix(dt): 工具结果带当前空间", state: "opened", draft: false,
  web_url: "https://git.n.xiaomi.com/olap/miergo/-/merge_requests/187",
  created_at: "2026-12-01T10:00:00.000+08:00", updated_at: "2026-12-07T11:38:58.555+08:00",
  source_branch: "fix/dt", target_branch: "main", author: { username: "someone" },
  labels: ["b", "a"], description: "body",
};

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("pull sources", () => {
  test("a polled merge request becomes an Event keyed by its own revision", () => {
    const dir = scratch("collie-poll-");
    try {
      const built = buildEvent({ connection, source, repo: "olap/miergo", kind: "merge_request", item, stateDir: dir, now: "2026-12-07T12:00:00.000Z", provider: "gitlab" });
      expect("event" in built).toBe(true);
      if (!("event" in built)) return;
      const { event } = built;
      expect(event.source).toBe("gitlab");
      expect(event.key).toBe("olap/miergo!187@2026-12-07T11:38:58.555+08:00");
      expect(event.type).toBe("merge_request.updated");
      expect(event.object).toEqual({ kind: "mr", id: "olap/miergo!187", url: item.web_url });
      expect(event.revision).toEqual({ kind: "updated_at", value: item.updated_at });
      expect(event.repo).toEqual({ path: "olap/miergo", name: "miergo", url: "https://git.n.xiaomi.com/olap/miergo.git" });
      expect(event.space_candidates).toEqual(["spf57"]);
      expect(event.data_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(event.content).toContain("\"updated_at\": \"2026-12-07T11:38:58.555+08:00\"");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the same revision read twice is the same Event, byte for byte", () => {
    const dir = scratch("collie-poll-");
    try {
      const first = buildEvent({ connection, source, repo: "olap/miergo", kind: "merge_request", item, stateDir: dir, now: "2026-12-07T12:00:00.000Z", provider: "gitlab" });
      const second = buildEvent({ connection, source, repo: "olap/miergo", kind: "merge_request", item, stateDir: dir, now: "2026-12-07T12:05:00.000Z", provider: "gitlab" });
      expect("event" in first && "event" in second).toBe(true);
      if (!("event" in first) || !("event" in second)) return;
      // Ingress refuses a repeat whose id, digest or object differ; a re-poll must not trip that.
      expect(second.event.id).toBe(first.event.id);
      expect(second.event.data_digest).toBe(first.event.data_digest);
      expect(second.event.object).toEqual(first.event.object);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an object created and never touched is an opened event", () => {
    const dir = scratch("collie-poll-");
    try {
      const fresh = { ...item, created_at: item.updated_at };
      const built = buildEvent({ connection, source, repo: "olap/miergo", kind: "merge_request", item: fresh, stateDir: dir, now: "2026-12-07T12:00:00.000Z", provider: "gitlab" });
      expect("event" in built && built.event.type).toBe("merge_request.opened");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an unmapped repository is refused, never guessed", () => {
    expect(spaceFor({ space_map: { "olap/miergo": "spf57" } }, "olap/miergo")).toBe("spf57");
    expect(spaceFor({}, "olap/miergo")).toBeNull();
    const dir = scratch("collie-poll-");
    try {
      const built = buildEvent({ connection, source: { ...source, space_map: {} }, repo: "olap/miergo", kind: "merge_request", item, stateDir: dir, now: "2026-12-07T12:00:00.000Z", provider: "gitlab" });
      expect(built).toEqual({ refused: "olap/miergo" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a polled object carries what the source says about it, and what changed since last time", async () => {
    const dir = scratch("collie-poll-facts-");
    const db = openStateDb(dir);
    try {
      // pollSource reports what it saw; remembering it is the caller's job, and only for a Message
      // the pipeline took — exactly what the service does after handleEvent.
      const read = async (items: unknown[], now: string) => {
        const result = await pollSource({
          connection, source: { ...source, repos: ["olap/miergo"] }, token: "tok", stateDir: dir, db,
          now: new Date(now), every: "60s", provider: "gitlab", name: "miergo-mrs",
          fetchItems: async () => items as any,
        });
        const state = readPollState(db, "miergo-mrs");
        rememberSightings(state, result.remembered);
        writePollState(db, "miergo-mrs", state);
        return result;
      };
      const first = await read([item], "2026-12-07T12:00:00.000Z");
      expect(first.events).toHaveLength(1);
      const event = first.events[0];
      // What the source says about the object, in Collie's own field names.
      expect(event).toMatchObject({
        state: "opened", author: "someone", labels: ["a", "b"], draft: false,
        // The item carries no assignees/reviewers: the source cannot say, which is null, not [].
        assignees: null, reviewers: null, milestone: null, merge_status: null,
      });
      // A first sighting says "opened"; nothing the API returned is lost from the body.
      expect(event.change).toEqual({ action: "opened", fields: [] });
      expect(event.content).toContain("\"raw\"");

      // One version later, with a label moved: the source says which fields changed.
      const second = await read([{ ...item, labels: ["a", "c"], updated_at: "2026-12-07T13:00:00.000+08:00" }], "2026-12-07T13:05:00.000Z");
      expect(second.events[0].change).toEqual({ action: "updated", fields: ["labels"] });

      // The same version again says nothing new.
      const third = await read([{ ...item, labels: ["a", "c"], updated_at: "2026-12-07T13:00:00.000+08:00" }], "2026-12-07T13:10:00.000Z");
      expect(third.events[0].change).toBe("unknown");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the read window covers two intervals and never less than five minutes", () => {
    expect(parseEvery("60s")).toBe(60_000);
    expect(parseEvery("2m")).toBe(120_000);
    expect(parseEvery("nonsense")).toBe(60_000);
    expect(parseEvery("1s")).toBe(5_000);
    expect(lookbackFor(60_000)).toBe(300_000);
    expect(lookbackFor(600_000)).toBe(1_200_000);
    const url = providers.gitlab.listUrl(connection, "olap/miergo", "merge_request", "opened", "2026-12-07T11:55:00.000Z");
    expect(url).toBe("https://git.n.xiaomi.com/api/v4/projects/olap%2Fmiergo/merge_requests?state=opened&updated_after=2026-12-07T11%3A55%3A00.000Z&order_by=updated_at&sort=desc&per_page=50");
  });

  test("polling twice lands one Event and one duplicate, and a source that is not due is left alone", async () => {
    const dir = scratch("collie-poll-service-");
    const vault = scratch("collie-vault-");
    const previous = process.env.COLLIE_SECRETS_HOME;
    process.env.COLLIE_SECRETS_HOME = vault;
    try {
      writeFileSync(join(vault, "vault.json"), JSON.stringify({ version: 1, secrets: { "gitlab-readonly": "tok" } }));
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": source },
      }));
      let reads = 0;
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        poll: { fetchItems: async () => { reads += 1; return [item]; } },
      });

      const first = await service.pollSources();
      expect(first.polled["miergo-mrs"]).toMatchObject({ events: 1, refused: 0, errors: [] });
      expect(service.ledger.inputs).toHaveLength(1);
      expect(service.ledger.inputs[0].key).toBe("olap/miergo!187@2026-12-07T11:38:58.555+08:00");

      // Not due yet: nothing is read.
      expect(await service.pollSources()).toEqual({ polled: {} });
      expect(reads).toBe(1);

      // Forced: the same revision is read again and is a duplicate, so no second Event.
      const again = await service.pollSources("miergo-mrs");
      expect(again.polled["miergo-mrs"]).toMatchObject({ events: 1 });
      expect(service.ledger.inputs).toHaveLength(1);
      const state = service.ingressView().activity;
      expect(state.sources["miergo-mrs"].counts).toMatchObject({ accepted: 1, duplicate: 1, refused: 0 });
      expect(state.sources["miergo-mrs"].last_error).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.COLLIE_SECRETS_HOME; else process.env.COLLIE_SECRETS_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
      rmSync(vault, { recursive: true, force: true });
    }
  });

  test("a connection whose token is not in the vault is reported, not read", async () => {
    const dir = scratch("collie-poll-notoken-");
    const vault = scratch("collie-vault-empty-");
    const previous = process.env.COLLIE_SECRETS_HOME;
    process.env.COLLIE_SECRETS_HOME = vault;
    try {
      writeFileSync(join(vault, "vault.json"), JSON.stringify({ version: 1, secrets: {} }));
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": source },
      }));
      let reads = 0;
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        poll: { fetchItems: async () => { reads += 1; return [item]; } },
      });
      const result = await service.pollSources("miergo-mrs");
      expect(reads).toBe(0);
      expect(result.polled["miergo-mrs"].error).toContain("no token in the vault");
      expect(service.ledger.inputs).toHaveLength(0);
      expect(service.ingressView().activity.sources["miergo-mrs"]).toMatchObject({
        consecutive_failures: 1, first_failure_at: expect.any(String),
      });
    } finally {
      if (previous === undefined) delete process.env.COLLIE_SECRETS_HOME; else process.env.COLLIE_SECRETS_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
      rmSync(vault, { recursive: true, force: true });
    }
  });
});

describe("backfill, replay, pause and health", () => {
  const withVault = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
    const dir = scratch("collie-poll-window-");
    const vault = scratch("collie-vault-window-");
    const previous = process.env.COLLIE_SECRETS_HOME;
    process.env.COLLIE_SECRETS_HOME = vault;
    try {
      writeFileSync(join(vault, "vault.json"), JSON.stringify({ version: 1, secrets: { "gitlab-readonly": "tok" } }));
      return await run(dir);
    } finally {
      if (previous === undefined) delete process.env.COLLIE_SECRETS_HOME; else process.env.COLLIE_SECRETS_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
      rmSync(vault, { recursive: true, force: true });
    }
  };

  test("a source with since reads only that window once, then returns to the steady lookback", async () => {
    await withVault(async (dir) => {
      const since = "2026-12-05T00:00:00.000Z";
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": { ...source, since } },
      }));
      const urls: string[] = [];
      const old = { ...item, iid: 1, updated_at: "2026-12-01T00:00:00.000Z", created_at: "2026-12-01T00:00:00.000Z" };
      const inside = { ...item, iid: 2, updated_at: "2026-12-06T00:00:00.000Z", created_at: "2026-12-06T00:00:00.000Z" };
      let clock = new Date("2026-12-07T12:00:00.000Z");
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        now: () => clock,
        poll: { fetchItems: async (url) => { urls.push(url); return [old, inside]; } },
      });

      // Before the first poll: since is configured and the backfill has not run yet.
      expect(service.sourceList().sources[0]).toMatchObject({
        name: "miergo-mrs", since, since_applied: null, backfill_pending: true, paused: false,
      });
      // The health row is there before the first poll too, and says the same backfill state.
      expect(service.ingressView().activity.sources["miergo-mrs"]).toMatchObject({
        last_polled_at: null, consecutive_failures: 0, first_failure_at: null,
        since_applied: null, backfill_pending: true,
      });
      const first = await service.pollSources();
      expect(urls[0]).toContain(`updated_after=${encodeURIComponent(since)}`);
      expect(first.polled["miergo-mrs"]).toMatchObject({ events: 1, since });
      // Only the object inside [since, now] was read: the older one was filtered out.
      expect(service.ledger.inputs).toHaveLength(1);
      expect(service.ledger.inputs[0].key).toContain("olap/miergo!2@2026-12-06T00:00:00.000Z");
      expect(service.sourceList().sources[0]).toMatchObject({ since, since_applied: since, backfill_pending: false });
      expect(service.ingressView().activity.sources["miergo-mrs"]).toMatchObject({
        since_applied: since, backfill_pending: false,
      });

      // The next poll is due two minutes later and reads the steady-state lookback (5m), not since.
      clock = new Date("2026-12-07T12:02:00.000Z");
      urls.length = 0;
      const second = await service.pollSources();
      const lookback = "2026-12-07T11:57:00.000Z";
      expect(second.polled["miergo-mrs"].since).toBe(lookback);
      expect(urls[0]).toContain(`updated_after=${encodeURIComponent(lookback)}`);
    });
  });

  test("a disabled source with since is not reported as a pending backfill", async () => {
    await withVault(async (dir) => {
      const since = "2026-12-05T00:00:00.000Z";
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": { ...source, since, enabled: false } },
      }));
      let reads = 0;
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        poll: { fetchItems: async () => { reads += 1; return [item]; } },
      });

      expect(service.sourceList().sources[0]).toMatchObject({ since, enabled: false, backfill_pending: false });
      expect(service.ingressView().activity.sources["miergo-mrs"]).toBeUndefined();
      expect((await service.pollSources()).polled).toEqual({});
      expect(reads).toBe(0);
    });
  });

  test("an explicit poll window reads only [since, until] and leaves the source's since alone", async () => {
    await withVault(async (dir) => {
      const sourceSince = "2026-12-05T00:00:00.000Z";
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": { ...source, since: sourceSince } },
      }));
      const early = { ...item, iid: 1, updated_at: "2026-12-01T00:00:00.000Z", created_at: "2026-12-01T00:00:00.000Z" };
      const middle = { ...item, iid: 2, updated_at: "2026-12-06T00:00:00.000Z", created_at: "2026-12-06T00:00:00.000Z" };
      const late = { ...item, iid: 3, updated_at: "2026-12-09T00:00:00.000Z", created_at: "2026-12-09T00:00:00.000Z" };
      const urls: string[] = [];
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        now: () => new Date("2026-12-10T00:00:00.000Z"),
        poll: { fetchItems: async (url) => { urls.push(url); return [early, middle, late]; } },
      });

      const replayed = await service.pollSources("miergo-mrs", {
        since: "2026-12-05T00:00:00.000Z", until: "2026-12-07T00:00:00.000Z",
      });
      expect(urls[0]).toContain(`updated_after=${encodeURIComponent("2026-12-05T00:00:00.000Z")}`);
      expect(replayed.polled["miergo-mrs"]).toMatchObject({
        events: 1, since: "2026-12-05T00:00:00.000Z", until: "2026-12-07T00:00:00.000Z",
      });
      expect(service.ledger.inputs.map((input) => input.key)).toEqual(["olap/miergo!2@2026-12-06T00:00:00.000Z"]);
      // An explicit replay is not the backfill: the source's own since still runs first.
      expect(service.sourceList().sources[0]).toMatchObject({ since: sourceSince, since_applied: null, backfill_pending: true });

      await expect(service.pollSources("miergo-mrs", { since: "not-a-time" })).rejects.toThrow("since is not a valid timestamp");
      await expect(service.pollSources("miergo-mrs", {
        since: "2026-12-09T00:00:00.000Z", until: "2026-12-05T00:00:00.000Z",
      })).rejects.toThrow("until is before since");

      // A window needs a lower bound: until alone would otherwise silently read the steady lookback.
      await expect(service.pollSources("miergo-mrs", { until: "2026-12-07T00:00:00.000Z" }))
        .rejects.toThrow("until requires since");
      expect(service.sourceList().sources[0]).toMatchObject({ since: sourceSince, since_applied: null, backfill_pending: true });
    });
  });

  test("a steady-state poll reads one provider page, not the whole history", async () => {
    const dir = scratch("collie-poll-steady-page-");
    const db = openStateDb(dir);
    try {
      const items = Array.from({ length: 50 }, (_, index) => ({
        ...item, iid: index + 1, updated_at: "2026-12-07T12:00:00.000Z", created_at: "2026-12-07T12:00:00.000Z",
      }));
      const urls: string[] = [];
      const result = await pollSource({
        connection, source: { ...source, repos: ["olap/miergo"] }, token: "tok", stateDir: dir, db,
        now: new Date("2026-12-07T12:05:00.000Z"), every: "60s", provider: "gitlab", name: "miergo-mrs",
        fetchItems: async (url) => { urls.push(url); return items as any; },
      });
      expect(urls).toHaveLength(1);
      expect(urls[0]).not.toMatch(/[?&]page=/);
      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a replay window wider than one provider page is read across pages", async () => {
    const dir = scratch("collie-poll-pages-");
    const db = openStateDb(dir);
    try {
      const since = "2026-12-05T00:00:00.000Z";
      const until = "2026-12-07T00:00:00.000Z";
      const items = Array.from({ length: 120 }, (_, index) => {
        const at = new Date(Date.UTC(2026, 11, 6, 0, index)).toISOString();
        return { ...item, iid: index + 1, updated_at: at, created_at: at };
      });
      const urls: string[] = [];
      const result = await pollSource({
        connection, source: { ...source, repos: ["olap/miergo"] }, token: "tok", stateDir: dir, db,
        now: new Date("2026-12-10T00:00:00.000Z"), every: "60s", provider: "gitlab", name: "miergo-mrs",
        since, until,
        fetchItems: async (url) => {
          urls.push(url);
          const page = Number(new URL(url).searchParams.get("page") ?? "1");
          return items.slice((page - 1) * 50, page * 50) as any;
        },
      });
      expect(urls).toHaveLength(3);
      expect(urls[0]).toContain(`updated_before=${encodeURIComponent(until)}`);
      expect(urls[1]).toContain("page=2");
      expect(urls[2]).toContain("page=3");
      expect(result.errors).toEqual([]);
      expect(result.events).toHaveLength(120);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a bounded window drops an object whose updated_at cannot be parsed", async () => {
    const dir = scratch("collie-poll-window-bad-time-");
    const db = openStateDb(dir);
    try {
      const bad = { ...item, iid: 2, updated_at: "not-a-date" };
      const result = await pollSource({
        connection, source: { ...source, repos: ["olap/miergo"] }, token: "tok", stateDir: dir, db,
        now: new Date("2026-12-10T00:00:00.000Z"), every: "60s", provider: "gitlab", name: "miergo-mrs",
        since: "2026-12-05T00:00:00.000Z", until: "2026-12-08T00:00:00.000Z",
        fetchItems: async () => [item, bad] as any,
      });
      expect(result.errors).toEqual([]);
      expect(result.events).toHaveLength(1);
      expect(result.events[0].key).toContain("olap/miergo!187@");
      expect(result.warnings).toEqual([expect.stringContaining("without a readable updated_at")]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a successful read completes the backfill even when the pipeline later refuses an event", async () => {
    await withVault(async (dir) => {
      const since = "2026-12-05T00:00:00.000Z";
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": { ...source, since } },
      }));
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        poll: { fetchItems: async () => [item] },
      });
      (service as any).handleEvent = async () => { throw new Error("pipeline down"); };

      const first = await service.pollSources("miergo-mrs");
      expect(first.polled["miergo-mrs"].errors.join(" ")).toContain("pipeline down");
      expect(service.sourceList().sources[0]).toMatchObject({ since, since_applied: since, backfill_pending: false });
    });
  });

  test("a persistent item error completes the backfill instead of re-reading the window every tick", async () => {
    await withVault(async (dir) => {
      const since = "2026-12-05T00:00:00.000Z";
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": { ...source, since } },
      }));
      const malformed = { ...item, iid: 2, web_url: "" };
      const urls: string[] = [];
      let clock = new Date("2026-12-07T12:00:00.000Z");
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        now: () => clock,
        poll: { fetchItems: async (url) => { urls.push(url); return [item, malformed]; } },
      });

      const first = await service.pollSources("miergo-mrs");
      expect(first.polled["miergo-mrs"].errors.join(" ")).toContain("without id, updated_at or url");
      expect(service.sourceList().sources[0]).toMatchObject({ since, since_applied: since, backfill_pending: false });

      clock = new Date("2026-12-07T12:02:00.000Z");
      urls.length = 0;
      await service.pollSources("miergo-mrs");
      const lookback = "2026-12-07T11:57:00.000Z";
      expect(urls[0]).toContain(`updated_after=${encodeURIComponent(lookback)}`);
      expect(urls[0]).not.toContain(encodeURIComponent(since));
    });
  });

  test("a fetch failure keeps the backfill pending and retries the window", async () => {
    await withVault(async (dir) => {
      const since = "2026-12-05T00:00:00.000Z";
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": { ...source, since } },
      }));
      let fail = true;
      const urls: string[] = [];
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        poll: { fetchItems: async (url) => { urls.push(url); if (fail) throw new Error("404 for repo"); return [item]; } },
      });

      const first = await service.pollSources("miergo-mrs");
      expect(first.polled["miergo-mrs"].errors.join(" ")).toContain("404 for repo");
      expect(service.sourceList().sources[0]).toMatchObject({ since_applied: null, backfill_pending: true });

      fail = false;
      urls.length = 0;
      await service.pollSources("miergo-mrs");
      expect(urls[0]).toContain(`updated_after=${encodeURIComponent(since)}`);
      expect(service.sourceList().sources[0]).toMatchObject({ since_applied: since, backfill_pending: false });
    });
  });

  test("a note expansion read failure reports an error and keeps the backfill pending", async () => {
    await withVault(async (dir) => {
      const since = "2026-12-05T00:00:00.000Z";
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-notes": { ...source, kinds: ["note"], since } },
      }));
      let notesFail = true;
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        now: () => new Date("2026-12-07T12:00:00.000Z"),
        poll: {
          fetchItems: async (url) => {
            if (url.includes("/notes")) {
              if (notesFail) throw new Error("403 for notes");
              return [{
                id: 42, body: "a comment", updated_at: item.updated_at, created_at: item.updated_at,
                html_url: "https://git.example/olap/miergo/-/merge_requests/187#note_42",
              }];
            }
            return [item];
          },
        },
      });

      const first = await service.pollSources("miergo-notes");
      expect(first.polled["miergo-notes"].errors.join(" ")).toContain("403 for notes");
      expect(first.polled["miergo-notes"].events).toBe(0);
      expect(service.sourceList().sources[0]).toMatchObject({ since_applied: null, backfill_pending: true });

      notesFail = false;
      const second = await service.pollSources("miergo-notes");
      expect(second.polled["miergo-notes"].errors).toEqual([]);
      expect(second.polled["miergo-notes"].events).toBe(1);
      expect(service.sourceList().sources[0]).toMatchObject({ since_applied: since, backfill_pending: false });
    });
  });

  test("a truncated backfill stays visible after the next steady poll", async () => {
    await withVault(async (dir) => {
      const since = "2026-12-05T00:00:00.000Z";
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": { ...source, since } },
      }));
      // 50 out-of-window objects per page reach the 40-page cap without building a single Event.
      const old = Array.from({ length: 50 }, (_, index) => ({
        ...item, iid: index + 1, updated_at: "2026-12-01T00:00:00.000Z", created_at: "2026-12-01T00:00:00.000Z",
      }));
      let full = true;
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        poll: { fetchItems: async () => full ? old : [item] },
      });

      const first = await service.pollSources("miergo-mrs");
      expect(first.polled["miergo-mrs"].warnings.join(" ")).toContain("truncated after 40 pages");
      const list = service.sourceList().sources[0];
      expect(list).toMatchObject({ since, since_applied: since, backfill_pending: false });
      expect(list.since_warnings.join(" ")).toContain("truncated after 40 pages");
      expect(service.ingressView().activity.sources["miergo-mrs"].last_warnings.join(" ")).toContain("truncated");
      expect(service.ingressView().activity.sources["miergo-mrs"].since_warnings.join(" ")).toContain("truncated");

      // The next steady poll has no warnings of its own; the truncated backfill stays on record.
      full = false;
      await service.pollSources("miergo-mrs");
      const after = service.sourceList().sources[0];
      expect(after.since_warnings.join(" ")).toContain("truncated after 40 pages");
      expect(after.activity.last_warnings).toEqual([]);
      expect(service.ingressView().activity.sources["miergo-mrs"].since_warnings.join(" ")).toContain("truncated");
    });
  });

  test("an unnamed replay window still skips paused sources", async () => {
    await withVault(async (dir) => {
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: {
          "paused-one": { ...source, paused: true },
          "active-one": source,
        },
      }));
      let reads = 0;
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        now: () => new Date("2026-12-10T00:00:00.000Z"),
        poll: { fetchItems: async () => { reads += 1; return [item]; } },
      });

      const replayed = await service.pollSources(undefined, {
        since: "2026-12-05T00:00:00.000Z", until: "2026-12-08T00:00:00.000Z",
      });
      expect(replayed.polled["paused-one"]).toEqual({ skipped: "paused" });
      expect(replayed.polled["active-one"]).toMatchObject({ events: 1 });
      expect(reads).toBe(1);
    });
  });

  test("a paused source is skipped by the tick and says so, but an explicit poll still runs", async () => {
    await withVault(async (dir) => {
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": { ...source, paused: true } },
      }));
      let reads = 0;
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        poll: { fetchItems: async () => { reads += 1; return [item]; } },
      });
      const tick = await service.pollSources();
      expect(tick.polled["miergo-mrs"]).toEqual({ skipped: "paused" });
      expect(reads).toBe(0);
      expect(service.sourceList().sources[0]).toMatchObject({ name: "miergo-mrs", paused: true });

      const explicit = await service.pollSources("miergo-mrs");
      expect(reads).toBe(1);
      expect(explicit.polled["miergo-mrs"]).toMatchObject({ events: 1 });
    });
  });

  test("consecutive failures count up with their first time, and a good poll clears them", async () => {
    await withVault(async (dir) => {
      writeFileSync(join(dir, "sources.json"), JSON.stringify({
        connections: { "gitlab-internal": connection },
        sources: { "miergo-mrs": source },
      }));
      let fail = true;
      let clock = new Date("2026-12-07T12:00:00.000Z");
      const service = new CollieService({
        stateDir: dir, configDir: dir, ruleset, agent: { run: async () => ({ tasks: [] }) },
        now: () => clock,
        poll: { fetchItems: async () => { if (fail) throw new Error("provider down"); return [item]; } },
      });

      await service.pollSources("miergo-mrs");
      let health = service.ingressView().activity.sources["miergo-mrs"];
      expect(health).toMatchObject({
        consecutive_failures: 1, first_failure_at: "2026-12-07T12:00:00.000Z",
      });
      expect(health.last_error).toContain("provider down");

      clock = new Date("2026-12-07T12:10:00.000Z");
      await service.pollSources("miergo-mrs");
      health = service.ingressView().activity.sources["miergo-mrs"];
      expect(health).toMatchObject({
        consecutive_failures: 2, first_failure_at: "2026-12-07T12:00:00.000Z",
      });

      fail = false;
      clock = new Date("2026-12-07T12:20:00.000Z");
      await service.pollSources("miergo-mrs");
      health = service.ingressView().activity.sources["miergo-mrs"];
      expect(health).toMatchObject({ consecutive_failures: 0, first_failure_at: null, last_error: null });
    });
  });
});
