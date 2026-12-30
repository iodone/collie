import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKER_TEMPLATE } from "../kernel/roles.ts";
import { roleInstructions } from "../plugins/herdr/launch.ts";

describe("worker role template", () => {
  test("the worker prompt names omp and pi as helper agents", () => {
    expect(WORKER_TEMPLATE).toContain("codex, claude, omp or pi");
    expect(WORKER_TEMPLATE).toContain("omp --approval-mode=always-ask");
    expect(WORKER_TEMPLATE).toContain("pi --tools read,grep,find,ls");
    expect(WORKER_TEMPLATE).not.toContain("codex or claude");
  });

  test("a legacy Shepherdr template is replaced; a person's own template stays as written", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-worker-template-"));
    try {
      const path = join(dir, "roles", "worker.md");
      mkdirSync(join(dir, "roles"), { recursive: true });
      writeFileSync(path, "---\nname: worker\n---\n- Shepherdr itself misbehaving\n");
      const text = roleInstructions(dir);
      expect(text).not.toContain("Shepherdr");
      expect(readFileSync(path, "utf8")).toBe(WORKER_TEMPLATE);

      writeFileSync(path, "---\nname: worker\n---\nMy own words.\n");
      expect(roleInstructions(dir)).toBe("My own words.");
      expect(readFileSync(path, "utf8")).toBe("---\nname: worker\n---\nMy own words.\n");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
