import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderBrief } from "../kernel/brief.ts";

const event = await Bun.file(new URL("../protocol/fixtures/event.json", import.meta.url)).json();

describe("task brief", () => {
  test("renders the playbook metadata and path, never its body", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-brief-"));
    try {
      const file = join(dir, "playbooks", "feature.md");
      mkdirSync(join(dir, "playbooks"), { recursive: true });
      writeFileSync(file, "---\nname: feature\ndescription: Feature\nversion: 1\n---\n\n实现、review、verify，最后 ready。\n");
      const path = renderBrief(
        { kind: "coordinator", laneKey: "lane", space: "collie", event } as any,
        dir,
        { name: "feature", description: "Feature", version: 1, file },
        "---\nkind: role\n---\n你负责这个 task 的本地编排。",
        { roles: [{ name: "reviewer", description: "Reviewer", file: "/roles/reviewer.md" }] },
        "---\nname: collie-cli\n---\n# Collie CLI\n\ncollie task ready <task>",
      );
      const text = readFileSync(path, "utf8");
      expect(text).toContain("## Playbook: Feature (feature@1)");
      expect(text).toContain(`Playbook 文件：${file}`);
      expect(text).not.toContain("实现、review、verify，最后 ready。");
      expect(text).toContain("## Driver");
      expect(text).toContain("你负责这个 task 的本地编排。");
      expect(text).toContain("## Role catalog");
      expect(text).toContain("reviewer — Reviewer (/roles/reviewer.md)");
      expect(text).toContain("## Collie CLI");
      expect(text).toContain("collie task ready <task>");
      expect(text).toContain("用 collie task ready");
      expect(text).not.toContain("collie-task ready");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
