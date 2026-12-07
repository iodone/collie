import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { intakeEvent } from "../service/intake.ts";

describe("generic intake", () => {
  test("keeps an open envelope as data and builds only the Event shell", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-intake-"));
    try {
      const event = intakeEvent({
        native_id: "evt-9",
        event: "note.created",
        occurred_at: "2026-11-19T10:00:00+00:00",
        source: "gitlab",
        subject: "olap/miergo",
        payload: { anything: "the agent reads this later" },
        space: "collie",
      }, dir);
      expect(event).toMatchObject({
        source: "gitlab", key: "evt-9", type: "note.created",
        object: { kind: "none", id: "olap/miergo" },
        project: "miergo", space_candidates: ["collie"],
      });
      expect(event.data_ref).toMatch(/intake\/ev_[0-9a-z]+\.json$/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("carries a source-declared revision into the Event shell, and refuses a malformed one", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-intake-"));
    try {
      const event = intakeEvent({
        native_id: "evt-10", event: "merge_request.updated", source: "gitlab", subject: "olap/materialize!113",
        payload: { anything: "the agent reads this later" }, space: "collie",
        revision: { kind: "git", value: "814d388a", ref: "feat/mill-proxy-account-auth" },
      }, dir);
      expect(event.revision).toEqual({ kind: "git", value: "814d388a", ref: "feat/mill-proxy-account-auth" });
      // A producer that declares a version badly is loud, not silently dropped.
      expect(() => intakeEvent({
        native_id: "evt-11", event: "merge_request.updated", source: "gitlab", subject: "olap/materialize!113",
        payload: {}, space: "collie", revision: { kind: "git" },
      }, dir)).toThrow("invalid revision value");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("routes an envelope that names no Space by the project it is about", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-intake-"));
    try {
      const routed = intakeEvent({
        native_id: "evt-12", event: "merge_request.updated", source: "gitlab", subject: "olap/materialize!113",
        payload: {}, space: undefined, space_candidates: undefined,
      }, dir, { spacesForProject: (project) => (project === "materialize" ? ["spf57", "sp273"] : []) });
      expect(routed.space_candidates).toEqual(["spf57", "sp273"]);

      // Nobody claims the project: the envelope still has to say which Space it is for.
      expect(() => intakeEvent({
        native_id: "evt-13", event: "merge_request.updated", source: "gitlab", subject: "olap/kyuubi!980",
        payload: {},
      }, dir, { spacesForProject: () => [] })).toThrow("generic intake requires space or space_candidates");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("passes an already-formed Event through unchanged", () => {
    const event = { id: "ev_12345678", source: "cron", key: "tick", type: "cron.tick", data_ref: "/tmp/x", data_digest: "sha256:" + "0".repeat(64), merge: {} };
    const dir = mkdtempSync(join(tmpdir(), "collie-intake-"));
    try { expect(intakeEvent(event, dir)).toBe(event); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
