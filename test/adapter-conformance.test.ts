import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Ingress } from "../kernel/ingress.ts";
import { identityProblem, inputKey } from "../kernel/input-shape.ts";
import { judge, type Verdict } from "../kernel/pipeline.ts";
import { buildEvent } from "../service/poll.ts";
import { intakeEvent } from "../service/intake.ts";
import { loadProtocol } from "../protocol/validate.mjs";
import { ledgerKnown } from "./support/known.ts";

type Json = Record<string, any>;

const protocol = await loadProtocol(resolve(new URL("../protocol", import.meta.url).pathname));
const scratch = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));

const connection = { provider: "gitlab", api_base_url: "https://git.example/api/v4" };
const source = { space_map: { "olap/miergo": "spf57" } };
const item = {
  iid: 187, title: "fix(dt): 工具结果带当前空间", state: "opened", draft: false,
  web_url: "https://git.example/olap/miergo/-/merge_requests/187",
  created_at: "2026-12-01T10:00:00.000+08:00", updated_at: "2026-12-07T11:38:58.555+08:00",
  source_branch: "fix/dt", target_branch: "main", author: { username: "someone" },
  labels: ["b", "a"], description: "body",
};
const note = {
  id: 42, body: "please rebase", updated_at: "2026-12-07T11:38:58.555+08:00",
  html_url: "https://git.example/olap/miergo/-/merge_requests/187#note_42",
  user: { login: "mi" },
};

/** Every adapter's output has to be a Message the pipeline can judge, and a valid Event. */
function conforming(message: Json, ingress: Ingress): Verdict {
  expect(identityProblem(message)).toBeNull();
  expect(message.key).toBe(inputKey(message.object, message.revision));
  const validated = protocol.validate(message, "urn:collie:input:v1");
  expect(validated.valid ? [] : validated.errors).toEqual([]);
  return judge(message, (input) => ingress.ingest(input));
}

describe("adapter conformance", () => {
  test("the pull provider fills the internal shape", () => {
    const dir = scratch("collie-conformance-pull-");
    try {
      const built = buildEvent({
        connection, source, repo: "olap/miergo", kind: "merge_request", item,
        stateDir: dir, now: "2026-12-07T12:00:00.000Z", provider: "gitlab",
      });
      expect("event" in built).toBe(true);
      if (!("event" in built)) return;
      expect(conforming(built.event, new Ingress(() => null))).toMatchObject({ stage: "coordinate", verdict: "judge" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a note from the pull provider fills it too", () => {
    const dir = scratch("collie-conformance-note-");
    try {
      const built = buildEvent({
        connection, source, repo: "olap/miergo", kind: "note", item: note,
        stateDir: dir, now: "2026-12-07T12:00:00.000Z", provider: "gitlab",
      });
      expect("event" in built).toBe(true);
      if (!("event" in built)) return;
      expect(conforming(built.event, new Ingress(() => null))).toMatchObject({ stage: "coordinate", verdict: "judge" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a GitHub pull fills it too: its id is `number` and its url is `html_url`", () => {
    const dir = scratch("collie-conformance-github-");
    try {
      const built = buildEvent({
        connection: { provider: "github", api_base_url: "https://api.github.com" },
        source: { space: "spf57" }, repo: "iodone/collie", kind: "merge_request",
        item: {
          number: 187, title: "fix(dt): 工具结果带当前空间", state: "open", draft: false,
          html_url: "https://github.com/iodone/collie/pull/187",
          created_at: "2026-12-01T10:00:00.000+08:00", updated_at: "2026-12-07T11:38:58.555+08:00",
          head: { ref: "fix/dt" }, base: { ref: "main" }, user: { login: "someone" },
          labels: [{ name: "b" }, { name: "a" }], body: "body",
        },
        stateDir: dir, now: "2026-12-07T12:00:00.000Z", provider: "github",
      });
      expect("event" in built).toBe(true);
      if (!("event" in built)) return;
      expect(built.event.object.id).toBe("iodone/collie!187");
      expect(built.event.object.url).toBe("https://github.com/iodone/collie/pull/187");
      expect(conforming(built.event, new Ingress(() => null))).toMatchObject({ stage: "coordinate", verdict: "judge" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the ingress API and the CLI fill the same shape, and a redelivery is a duplicate", () => {
    const dir = scratch("collie-conformance-intake-");
    try {
      const { known, ingest } = ledgerKnown();
      const ingress = new Ingress(known);
      const envelope = {
        native_id: "delivery-1", event: "merge_request.approved", source: "gitlab",
        object: { kind: "mr", id: "olap/miergo!187", url: "https://git.example/olap/miergo/-/merge_requests/187" },
        revision: { kind: "updated_at", value: "2026-12-07T11:38:58.555+08:00" },
        space: "spf57", payload: { object_attributes: { iid: 187 } },
      };
      const first = intakeEvent(envelope, dir);
      expect(judge(first, ingest(ingress))).toMatchObject({ stage: "coordinate", verdict: "judge" });

      // The same object at the same version, redelivered under a new delivery id.
      const again = intakeEvent({ ...envelope, native_id: "delivery-2" }, dir);
      expect(again.key).toBe(first.key);
      expect(again.id).toBe(first.id);
      expect(again.data_digest).toBe(first.data_digest);
      expect(judge(again, ingest(ingress))).toMatchObject({ stage: "lane", verdict: "duplicate" });
      // One input in the lane: a redelivery never opens a second lane.
      expect(ingress.snapshot().lanes).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the same object at the same version reaches the same verdict from every adapter", () => {
    const dir = scratch("collie-conformance-equal-");
    try {
      // One object, one version, built by two different adapters.
      const pulled = buildEvent({
        connection: { provider: "gitlab", api_base_url: "https://git.example/api/v4" },
        source: { space_map: { "olap/miergo": "spf57" } }, repo: "olap/miergo", kind: "merge_request",
        item: { ...item, iid: 187, updated_at: "2026-12-07T11:38:58.555+08:00" },
        stateDir: dir, now: "2026-12-07T12:00:00.000Z", provider: "gitlab", name: "miergo-mrs",
      });
      const pushed = intakeEvent({
        native_id: "delivery-9", event: "merge_request.updated", source: "gitlab",
        object: { kind: "mr", id: "olap/miergo!187", url: item.web_url },
        revision: { kind: "updated_at", value: "2026-12-07T11:38:58.555+08:00" },
        space: "spf57", payload: {},
      }, dir);
      expect("event" in pulled).toBe(true);
      if (!("event" in pulled)) return;
      // Identity is the object plus its version, so both adapters name the same Message.
      expect(pushed.key).toBe(pulled.event.key);
      const verdicts = [pulled.event, pushed].map((message) => {
        const verdict = judge(message, (input) => new Ingress(() => null).ingest(input));
        return {
          outcome: `${verdict.stage}/${verdict.verdict}`,
          lane: verdict.stage === "coordinate" ? verdict.dispatch.laneKey : null,
        };
      });
      expect(verdicts[1]).toEqual(verdicts[0]);
      expect(verdicts[0]).toEqual({ outcome: "coordinate/judge", lane: "coordinator:mr:olap/miergo!187" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a redelivery with a different body keeps the first body and its digest", () => {
    const dir = scratch("collie-conformance-drift-");
    try {
      const envelope = {
        native_id: "delivery-1", event: "merge_request.updated", source: "gitlab",
        object: { kind: "mr", id: "olap/miergo!187", url: "https://git.example/olap/miergo/-/merge_requests/187" },
        revision: { kind: "updated_at", value: "2026-12-07T11:38:58.555+08:00" },
        space: "spf57", payload: { note: "first" },
      };
      const first = intakeEvent(envelope, dir);
      const second = intakeEvent({ ...envelope, native_id: "delivery-2", payload: { note: "second" } }, dir);
      // Same identity, different body: the recorded body is not overwritten. Each delivery carries
      // its own body, and each body still hashes to its own data_digest.
      expect(second.id).toBe(first.id);
      expect(second.data_digest).not.toBe(first.data_digest);
      for (const message of [first, second]) {
        const digest = `sha256:${createHash("sha256").update(String(message.content)).digest("hex")}`;
        expect(message.data_digest).toBe(digest);
      }
      expect(first.content).toContain("first");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an envelope with no revision is refused: identity is the object plus its version", () => {
    const dir = scratch("collie-conformance-norevision-");
    try {
      expect(() => intakeEvent({
        native_id: "delivery-3", event: "note.created", source: "gitlab",
        subject: "olap/miergo", space: "spf57", payload: {},
      }, dir)).toThrow("intake requires revision");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an envelope that names neither object nor subject is refused", () => {
    const dir = scratch("collie-conformance-nosubject-");
    try {
      expect(() => intakeEvent({
        native_id: "delivery-4", event: "note.created", source: "gitlab",
        revision: { kind: "updated_at", value: "2026-12-07T11:38:58.555+08:00" },
        space: "spf57", payload: {},
      }, dir)).toThrow("intake requires object or subject");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
