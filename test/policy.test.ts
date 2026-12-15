// The standing instructions the Coordinator is told, for every combination of what is set. The
// strategy is one sentence: Collie's own, then Everywhere's, then the Space's — each replacing the
// one before it, never appended to it, and never another Space's.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { DEFAULT_POLICY } from "../service/settings.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const event = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();
const paths: string[] = [];
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });

/** A service whose Coordinator keeps the job it was handed and refuses the Message. */
function serviceWithJobs(dir = mkdtempSync(join(tmpdir(), "collie-policy-"))) {
  paths.push(dir);
  const jobs: Record<string, any>[] = [];
  const service = new CollieService({
    stateDir: dir, configDir: dir, ruleset, agent: { run: async () => [] },
    decide: (job) => { jobs.push(job); return { decision: null, request: null, message: null, dismissed: { reason: "not this Space's work" } }; },
  });
  return { service, jobs, dir };
}

/** One judgment about an object of its own, so every case gets a lane of its own. */
const about = (iid: number) => ({
  ...event, id: `ev_000000${iid}`, key: `mr!${iid}@head_sha`,
  object: { ...event.object, id: `mr!${iid}` },
  merge: { ...event.merge, lane_key: `mr-review:mr:mr!${iid}`, object_key: `mr:mr!${iid}` },
});

const EVERY = "Everywhere 的字";
const SPACE = "这个 Space 的字";
const CASES = [
  { name: "the first start filled Everywhere with Collie's own", everywhere: null, space: null, expected: DEFAULT_POLICY, source: "everywhere" },
  { name: "only Everywhere is set", everywhere: EVERY, space: null, expected: EVERY, source: "everywhere" },
  { name: "only the Space is set", everywhere: null, space: SPACE, expected: SPACE, source: "space" },
  { name: "both are set, and the Space's own replaces Everywhere's", everywhere: EVERY, space: SPACE, expected: SPACE, source: "space" },
];

describe("the standing instructions the Coordinator is told", () => {
  for (const item of CASES) {
    test(`${item.name}: the job carries exactly that`, async () => {
      const { service, jobs } = serviceWithJobs();
      if (item.everywhere !== null) await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: item.everywhere });
      if (item.space !== null) await service.writeWorkspaceSetting({ layer: "space", space: "collie", kind: "policy", value: item.space });

      // What the page shows for this Space, and what the Coordinator is told, are the same text.
      expect(service.workspaceSettings({ space: "collie" }).policy).toMatchObject({
        value: item.expected, source: item.source, own: item.space !== null,
        own_text: item.space ?? "",
      });
      await service.process(about(91));
      expect(jobs).toHaveLength(1);
      // Exact equality: a Space's own words replace what it inherits, and are never appended to it.
      expect(jobs[0].snapshot.policy).toBe(item.expected);
    });
  }

  test("another Space's words never reach this Space's judgment", async () => {
    const { service, jobs } = serviceWithJobs();
    await service.writeWorkspaceSetting({ layer: "space", space: "other", kind: "policy", value: "另一个 Space 的字" });
    await service.process(about(92));
    // What this Space inherits is Everywhere's own policy, not the other Space's words.
    expect(jobs[0].snapshot.policy).toBe(DEFAULT_POLICY);
  });

  test("Everywhere's Reset puts Collie's own policy back", async () => {
    const { service, jobs } = serviceWithJobs();
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: "我的覆盖" });
    // Reset writes the preset: what the page offers as Collie's own is what then runs.
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: DEFAULT_POLICY });
    await service.process(about(94));
    expect(jobs[0].snapshot.policy).toBe(DEFAULT_POLICY);
  });

  test("an emptied Everywhere stays empty: the first start happens once", async () => {
    const { service, jobs, dir } = serviceWithJobs();
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: null });
    await service.process(about(95));
    expect(jobs[0].snapshot.policy).toBe("");
    // A later start over the same state does not refill it: Reset is how Collie's own comes back.
    expect(serviceWithJobs(dir).service.workspaceSettings().policy.value).toBe("");
  });

  test("a Space's own words are its own: emptying them goes back to what it inherits", async () => {
    const { service, jobs } = serviceWithJobs();
    await service.writeWorkspaceSetting({ layer: "everywhere", kind: "policy", value: EVERY });
    await service.writeWorkspaceSetting({ layer: "space", space: "collie", kind: "policy", value: SPACE });
    await service.writeWorkspaceSetting({ layer: "space", space: "collie", kind: "policy", value: null });
    await service.process(about(93));
    expect(jobs[0].snapshot.policy).toBe(EVERY);
  });
});
