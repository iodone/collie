import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { intakeEvent } from "../service/intake.ts";

describe("generic intake", () => {
  test("keeps an open envelope as data and builds only the Message shell", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-intake-"));
    try {
      const event = intakeEvent({
        native_id: "evt-9",
        event: "note.created",
        occurred_at: "2026-11-19T10:00:00+00:00",
        source: "gitlab",
        subject: "olap/miergo",
        revision: { kind: "updated_at", value: "2026-11-19T10:00:00+00:00" },
        payload: { anything: "the agent reads this later" },
        space: "collie",
      }, dir);
      expect(event).toMatchObject({
        source: "gitlab", key: "olap/miergo@2026-11-19T10:00:00+00:00", type: "note.created",
        object: { kind: "none", id: "olap/miergo" },
        space_candidates: ["collie"],
      });
      // No project: Collie does not name one, and the shell carries only what the source said.
      expect(event).not.toHaveProperty("project");
      expect(event.data_ref).toMatch(/intake\/ev_[0-9a-z]+\.json$/);
      // The delivery id is not part of the Message: it identifies a delivery, not an object.
      expect(JSON.parse(readFileSync(event.data_ref, "utf8"))).not.toHaveProperty("native_id");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("carries a source-declared revision into the Message shell, and refuses a malformed one", () => {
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
      // A producer that declares no version at all cannot be identified, so it is refused.
      expect(() => intakeEvent({
        native_id: "evt-12", event: "merge_request.updated", source: "gitlab", subject: "olap/materialize!113",
        payload: {}, space: "collie",
      }, dir)).toThrow("intake requires revision");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("passes an already-formed Message through unchanged", () => {
    const event = {
      id: "ev_12345678", source: "cron", key: "tick-1@2026-11-19T10:00:00+00:00", type: "cron.tick",
      object: { kind: "none", id: "tick-1" }, revision: { kind: "updated_at", value: "2026-11-19T10:00:00+00:00" },
      data_ref: "/tmp/x", data_digest: "sha256:" + "0".repeat(64), merge: {},
    };
    const dir = mkdtempSync(join(tmpdir(), "collie-intake-"));
    try { expect(intakeEvent(event, dir)).toBe(event); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
