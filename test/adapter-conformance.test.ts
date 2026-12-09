import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Ingress } from "../kernel/ingress.ts";
import { identityProblem, messageKey } from "../kernel/message-shape.ts";
import { judge, type Verdict } from "../kernel/pipeline.ts";
import { buildEvent } from "../service/poll.ts";
import { intakeEvent } from "../service/intake.ts";
import { loadProtocol } from "../protocol/validate.mjs";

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
  expect(message.key).toBe(messageKey(message.object, message.revision));
  const validated = protocol.validate(message, "urn:collie:event:v1");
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
      expect(conforming(built.event, new Ingress())).toMatchObject({ stage: "coordinate", verdict: "judge" });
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
      expect(conforming(built.event, new Ingress())).toMatchObject({ stage: "coordinate", verdict: "judge" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the ingress API and the CLI fill the same shape, and a redelivery is a duplicate", () => {
    const dir = scratch("collie-conformance-intake-");
    try {
      const ingress = new Ingress();
      const envelope = {
        native_id: "delivery-1", event: "merge_request.approved", source: "gitlab",
        object: { kind: "mr", id: "olap/miergo!187", url: "https://git.example/olap/miergo/-/merge_requests/187" },
        revision: { kind: "updated_at", value: "2026-12-07T11:38:58.555+08:00" },
        space: "spf57", payload: { object_attributes: { iid: 187 } },
      };
      const first = intakeEvent(envelope, dir);
      expect(conforming(first, ingress)).toMatchObject({ stage: "coordinate", verdict: "judge" });

      // The same object at the same version, redelivered under a new delivery id.
      const again = intakeEvent({ ...envelope, native_id: "delivery-2" }, dir);
      expect(again.key).toBe(first.key);
      expect(again.id).toBe(first.id);
      expect(again.data_digest).toBe(first.data_digest);
      expect(conforming(again, ingress)).toMatchObject({ stage: "lane", verdict: "duplicate" });
      // One Message in the lane: a redelivery never opens a second Case.
      expect(ingress.snapshot().events).toHaveLength(1);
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
