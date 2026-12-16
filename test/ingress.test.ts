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
      expect(readFileSync(event.data_ref, "utf8")).toContain("\"updated_at\": \"2026-12-07T11:38:58.555+08:00\"");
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
      expect(readFileSync(event.data_ref, "utf8")).toContain("\"raw\"");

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
      expect(service.ledger.events).toHaveLength(1);
      expect(service.ledger.events[0].key).toBe("olap/miergo!187@2026-12-07T11:38:58.555+08:00");

      // Not due yet: nothing is read.
      expect(await service.pollSources()).toEqual({ polled: {} });
      expect(reads).toBe(1);

      // Forced: the same revision is read again and is a duplicate, so no second Event.
      const again = await service.pollSources("miergo-mrs");
      expect(again.polled["miergo-mrs"]).toMatchObject({ events: 1 });
      expect(service.ledger.events).toHaveLength(1);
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
      expect(service.ledger.events).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.COLLIE_SECRETS_HOME; else process.env.COLLIE_SECRETS_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
      rmSync(vault, { recursive: true, force: true });
    }
  });
});
