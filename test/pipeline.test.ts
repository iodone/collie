import { describe, expect, test } from "bun:test";
import { Ingress } from "../kernel/ingress.ts";
import { buildInput, type Input } from "../kernel/input-shape.ts";
import { judge, type Verdict } from "../kernel/pipeline.ts";
import { ledgerKnown } from "./support/known.ts";

type Json = Record<string, any>;

const at = "2026-12-07T12:00:00.000Z";
const digest = (seed: string): string => `sha256:${seed.repeat(64)}`;

const defaults: Input = {
  source: "gitlab",
  type: "merge_request.updated",
  object: { kind: "mr", id: "olap/miergo!187", url: "https://git.example/olap/miergo/-/merge_requests/187" },
  revision: { kind: "updated_at", value: "2026-12-07T11:38:58.555+08:00" },
  space_candidates: ["spf57"],
  data_ref: "/tmp/collie-pipeline/body.json",
  data_digest: digest("0"),
  received_at: at,
};

/** A conforming internal Message; the pipeline never learns which adapter produced it. */
const message = (input: Partial<Input> = {}): Json => buildInput({ ...defaults, ...input });
/** A Message whose shape has been broken after it was built. */
const broken = (overrides: Json): Json => ({ ...message(), ...overrides });

type Case = {
  name: string;
  steps: Json[];
  /** One `stage/verdict` per step. */
  expect: string[];
  reason?: string;
};

const cases: Case[] = [
  {
    name: "a conforming Message is judged",
    steps: [message()],
    expect: ["coordinate/judge"],
  },
  {
    name: "the same Message twice is a duplicate, never a second Case",
    steps: [message(), message()],
    expect: ["coordinate/judge", "lane/duplicate"],
  },
  {
    name: "a later revision of the same object merges into the open lane",
    steps: [message(), message({ revision: { kind: "updated_at", value: "2026-12-07T12:30:00.000+08:00" } })],
    expect: ["coordinate/judge", "lane/merged"],
  },
  {
    name: "the same identity with a different body is a duplicate, and the drift is reported",
    steps: [message(), broken({ data_digest: digest("1") })],
    expect: ["coordinate/judge", "lane/duplicate"],
    reason: "previous_digest",
  },
  {
    name: "a Message with no revision is refused: identity is the object plus its version",
    steps: [broken({ revision: undefined })],
    expect: ["validate/refused"],
    reason: "no revision",
  },
  {
    name: "a source-declared key is refused: the key is derived, never declared",
    steps: [broken({ key: "delivery-9" })],
    expect: ["validate/refused"],
    reason: "key must be olap/miergo!187@2026-12-07T11:38:58.555+08:00",
  },
  {
    name: "a Message with no object is refused",
    steps: [broken({ object: undefined })],
    expect: ["validate/refused"],
    reason: "no object",
  },
  {
    name: "an execution parameter smuggled into the Message is refused",
    steps: [broken({ prompt: "rm -rf /" })],
    expect: ["validate/refused"],
    reason: "prompt",
  },
  {
    name: "a body that is not a local absolute path is refused",
    steps: [broken({ data_ref: "https://example.com/body" })],
    expect: ["validate/refused"],
    reason: "data_ref",
  },
  {
    name: "a title that would be read as a command is refused",
    steps: [broken({ title: "unsafe {id}" })],
    expect: ["validate/refused"],
    reason: "title",
  },
  {
    name: "hops past the limit is recorded, not judged",
    steps: [message({ hops: 99 })],
    expect: ["lane/recorded"],
  },
  {
    name: "two candidate Spaces ask instead of taking the first",
    steps: [message({ space_candidates: ["spf57", "spc17"] })],
    expect: ["attribute/ask"],
  },
];

describe("the judgment pipeline", () => {
  for (const item of cases) {
    test(item.name, () => {
      const { known, ingest } = ledgerKnown();
      const ingress = new Ingress(known);
      const verdicts: Verdict[] = item.steps.map((step) => judge(step, ingest(ingress)));
      expect(verdicts.map((verdict) => `${verdict.stage}/${verdict.verdict}`)).toEqual(item.expect);
      if (item.reason) expect(JSON.stringify(verdicts.at(-1))).toContain(item.reason);
    });
  }

  test("a source's own rules dismiss a Message before the Coordinator is asked", () => {
    const { known, ingest } = ledgerKnown();
    const ingress = new Ingress(known);
    const labelled = message({ facts: { labels: ["skip"], author: "someone" } });
    const verdict = judge(labelled, ingest(ingress), { rules: { exclude: { labels: ["skip"] } } });
    expect(verdict).toMatchObject({ stage: "relevance", verdict: "dismissed", opened: true });
    expect(verdict.stage === "relevance" && verdict.reason).toContain("label skip");
    // The service closes the lane a dismissal opened, so a later update of the same object can be
    // judged instead of merging into a lane nobody is working on.
    if (verdict.stage === "relevance") ingress.completeLane(verdict.laneKey);
    const later = judge(message({ revision: { kind: "updated_at", value: "2026-12-07T13:00:00.000+08:00" } }), ingest(ingress));
    expect(later).toMatchObject({ stage: "coordinate", verdict: "judge" });
  });

  test("an include rule that nothing in the Message satisfies dismisses it too", () => {
    const { known, ingest } = ledgerKnown();
    const ingress = new Ingress(known);
    const verdict = judge(message({ facts: { labels: ["chore"], author: "someone" } }), ingest(ingress), {
      rules: { include: { labels: ["needs-work"] } },
    });
    expect(verdict).toMatchObject({ stage: "relevance", verdict: "dismissed" });
  });

  test("a bot author is a rule like any other", () => {
    const { known, ingest } = ledgerKnown();
    const ingress = new Ingress(known);
    const verdict = judge(message({ facts: { author: "dependabot[bot]" } }), ingest(ingress), { rules: { exclude: { bot: true } } });
    expect(verdict).toMatchObject({ stage: "relevance", verdict: "dismissed" });
    expect(verdict.stage === "relevance" && verdict.reason).toContain("bot=true");
  });

  test("a Message with no rules is judged whatever it carries", () => {
    const { known, ingest } = ledgerKnown();
    const ingress = new Ingress(known);
    const verdict = judge(message({ facts: { labels: ["skip"], author: "dependabot[bot]", draft: true } }), ingest(ingress));
    expect(verdict).toMatchObject({ stage: "coordinate", verdict: "judge" });
  });

  test("the verdict depends on the Message, not on the adapter that produced it", () => {
    const sources = ["gitlab", "flume", "cli"];
    const outcomes = sources.map((source) => {
      const { known, ingest } = ledgerKnown();
      const ingress = new Ingress(known);
      const first = judge(message({ source }), ingest(ingress));
      const second = judge(message({ source }), ingest(ingress));
      const laneKey = first.stage === "coordinate" ? first.dispatch.laneKey : null;
      return {
        steps: [first, second].map((verdict) => `${verdict.stage}/${verdict.verdict}`),
        laneKey,
      };
    });
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[2]).toEqual(outcomes[0]);
    expect(outcomes[0].steps).toEqual(["coordinate/judge", "lane/duplicate"]);
    // The lane names the object, never the source that delivered it.
    expect(outcomes[0].laneKey).toBe("coordinator:mr:olap/miergo!187");
  });
});
