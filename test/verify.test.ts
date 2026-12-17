import { afterEach, describe, expect, test } from "bun:test";
import { openStateDb } from "../plugins/state/db.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { CollaborationRegistry } from "../service/collaboration.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const paths: string[] = [];
const scratch = () => { const path = mkdtempSync(join(tmpdir(), "collie-verify-")); paths.push(path); return path; };
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });

function fakeAgent() {
  const calls: string[][] = [];
  return { calls, run: async (args: string[]) => {
    if (args[0] !== "list") calls.push(args);
    if (args[0] === "add") return { id: 7, key: "VER-7", ref: "VER-7" };
    if (args[0] === "start") return { id: 7, state: "running" };
    return {
      id: 7, key: "VER-7", state: "ready", started_at: 1_763_664_030_000, ready_at: 1_763_666_480_000,
      evidence: { summary: "done", details: "- verified", commits: { list: [["abc1234", "x"]] }, proof: { id: "proof-7", title: "checks" } },
    };
  } };
}

describe("playbook verify", () => {
  test("feature playbook verify=true 不变成 task verify 门禁", async () => {
    const dir = scratch();
    const agent = fakeAgent();
    const service = new CollieService({
      stateDir: dir, configDir: dir, ruleset, agent: { run: agent.run },
      collaboration: new CollaborationRegistry(dir),
      workspaces: { verify: { folder: dir } },
    });
    await service.createTicket({ space: "verify", title: "verify task", brief: "check", kind: "build" });
    expect(agent.calls[0]).not.toContain("verify=on");
    expect(agent.calls[0]).not.toContain("review=on");
  });

  test("Settings 只转发 driver runner；reviewer/verifier 仍由 brief 和 playbook 编排", async () => {
    const dir = scratch();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({
      spaces: {
        verify: {
          roles: {
            driver: { agent: "codex", model: "gpt-5", effort: "high", fast: true, perm: "full" },
            reviewer: { agent: "claude", model: "sonnet", effort: "low", fast: false, perm: "manual" },
            verifier: { agent: "codex", model: "o3", effort: "xhigh", fast: true, perm: "auto" },
          },
        },
      },
    }));
    const agent = fakeAgent();
    const service = new CollieService({
      stateDir: dir, configDir: dir, ruleset, agent: { run: agent.run }, settingsPath,
      collaboration: new CollaborationRegistry(dir),
      workspaces: { verify: { folder: dir } },
    });
    await service.createTicket({ space: "verify", title: "runner task", brief: "check", kind: "build" });
    // Nothing from an external system: the ticket is a person's input, the ready one the task layer's.
    expect(service.ledger.inputs.filter((input) => !["human", "collie"].includes(input.source))).toHaveLength(0);
    expect(service.ledger.inputs).toHaveLength(2);
    expect(service.ledger.inputs[0].source).toBe("human");
    expect(service.ledger.inputs[1].source).toBe("collie");
    expect(agent.calls[0]).toContain("--agent");
    expect(agent.calls[0]).toContain("codex");
    expect(agent.calls[0]).toContain("--model");
    expect(agent.calls[0]).toContain("gpt-5");
    expect(agent.calls[0]).toContain("--effort");
    expect(agent.calls[0]).toContain("high");
    expect(agent.calls[0]).toContain("--fast");
    expect(agent.calls[0]).toContain("true");
    expect(agent.calls[0]).toContain("--perm");
    expect(agent.calls[0]).toContain("full");
    expect(agent.calls[0]).not.toContain("--reviewer");
    expect(agent.calls[0]).not.toContain("--reviewer-model");
    expect(agent.calls[0]).not.toContain("--reviewer-effort");
    expect(agent.calls[0]).not.toContain("claude");
    const brief = agent.calls[0][agent.calls[0].indexOf("--prompt") + 1] ?? "";
    expect(brief.includes('; runner: {"agent":"claude","model":"sonnet","effort":"low","fast":false,"perm":"manual"}')).toBe(true);
    expect(brief.includes('; runner: {"agent":"codex","model":"o3","effort":"xhigh","fast":true,"perm":"auto"}')).toBe(true);
  });
});
