import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assistantCliArgs, assistantConfig } from "../plugins/agent/assistant.ts";
import { CollieService } from "../service/main.ts";
import { normalizeAssistantRunner } from "../service/settings.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const paths: string[] = [];
const scratch = () => { const path = mkdtempSync(join(tmpdir(), "collie-host-")); paths.push(path); return path; };
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });
const rolePromptRef = resolve(new URL("../templates/assistant.md", import.meta.url).pathname);

function agent() {
  const calls: string[][] = [];
  return { calls, run: async (args: string[]) => {
    if (args[0] !== "list") calls.push(args);
    if (args[0] === "add") return { id: 42, ref: "HAT-42" };
    if (args[0] === "start") return { id: 42, state: "running" };
    return {
      id: 42, key: "HAT-42", state: "ready", started_at: 1_763_664_030_000, ready_at: 1_763_666_480_000,
      evidence: { summary: "完成", details: "- 已复核", commits: { list: [["abc1234", "build"]] }, proof: { id: "proof-1", title: "tests passed" } },
    };
  } };
}

describe("Assistant Host", () => {
  test("space 覆盖 Everywhere，未配置不静默换 CLI", () => {
    const settings = {
      everywhere: { assistant: { cli: "codex", model: "default", effort: "high" } },
      spaces: { alpha: { assistant: { cli: "claude", effort: "medium" } } },
    };
    expect(assistantConfig(settings, "alpha")).toEqual({ cli: "claude", model: "default", effort: "medium" });
    expect(() => assistantConfig({}, "alpha")).toThrow("needs assistant.cli");
  });

  test("Assistant runner 的字段只在 service 一处校验：CLI / effort", () => {
    expect(normalizeAssistantRunner({ cli: "codex", model: "default", effort: "high" }))
      .toEqual({ cli: "codex", model: "default", effort: "high" });
    expect(normalizeAssistantRunner({ cli: "omp", model: "default", effort: "auto" }))
      .toEqual({ cli: "omp", model: "default", effort: "auto" });
    expect(normalizeAssistantRunner({ cli: "pi", model: "default", effort: "off" }))
      .toEqual({ cli: "pi", model: "default", effort: "off" });
    expect(() => normalizeAssistantRunner({ cli: "other", model: "default", effort: "high" })).toThrow("claude, codex, omp or pi");
    expect(() => normalizeAssistantRunner({ cli: "codex", model: "default", effort: "extreme" })).toThrow("invalid effort");
    expect(() => normalizeAssistantRunner({ cli: "codex", effort: "off" })).toThrow("invalid effort");
    expect(() => normalizeAssistantRunner({ cli: "pi", effort: "auto" })).toThrow("invalid effort");
    expect(() => normalizeAssistantRunner({ effort: "off" }, "claude")).toThrow("invalid effort");
    expect(normalizeAssistantRunner({ effort: "off" }, "omp")).toEqual({ effort: "off" });
    // Older effort words still save for Claude Code and Codex; omp-only levels do not.
    expect(normalizeAssistantRunner({ cli: "claude", effort: "ultra" })).toEqual({ cli: "claude", effort: "ultra" });
    expect(() => normalizeAssistantRunner({ cli: "claude", effort: "persistent" })).toThrow("invalid effort");
  });

  test("assistantCliArgs drops an effort the chosen CLI rejects", () => {
    expect(assistantCliArgs({ cli: "omp", effort: "ultra" })).not.toContain("--thinking=ultra");
    expect(assistantCliArgs({ cli: "pi", effort: "persistent" })).not.toContain("persistent");
    expect(assistantCliArgs({ cli: "omp", effort: "high" })).toContain("--thinking=high");
    // One-shot Assistants need bash to run `collie` and JSON output to parse the result.
    expect(assistantCliArgs({ cli: "omp", perm: "manual" }, "/app/data/omp-allow.yml"))
      .toEqual(expect.arrayContaining(["--approval-mode=always-ask", "--config=/app/data/omp-allow.yml"]));
    expect(assistantCliArgs({ cli: "pi" }, "/app/data/omp-allow.yml")).not.toContain("--config=/app/data/omp-allow.yml");
    expect(assistantCliArgs({ cli: "omp" })).toEqual(expect.arrayContaining(["--tools=read,bash", "--mode=json"]));
    expect(assistantCliArgs({ cli: "pi" })).toEqual(expect.arrayContaining(["--no-mcp", "--tools", "read,bash", "--mode", "json"]));
  });

  test("New / Build 是 human Message，不占事件预算，并实际 spawn", async () => {
    const dir = scratch();
    const worker = agent();
    const service = new CollieService({
      stateDir: dir, ruleset, rolePromptRef,
      workspaces: { "collie": { folder: "/repo/collie", cli: "codex" } },
      agent: { run: worker.run },
    });
    const created = await service.inboxCreate({
      space: "collie", title: "Build request", brief: "实现 New Build", kind: "build",
    });
    expect(service.ledger.decisions[0]).toMatchObject({ origin: "human" });
    expect(created.item_ref).toBe("HAT-42");
    expect(worker.calls.map((call) => call[0])).toEqual(["add", "start"]);
  });
});
