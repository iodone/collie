import { describe, expect, test } from "bun:test";
import { AGENTS, AGENT_NAMES, agentArgv, argvFor, argvModel, setOpts, workerArgv } from "../kernel/task-options.ts";
import { effortChoices } from "../core/agents.js";

describe("task agent options", () => {
  test("omp and pi are task agents with their display names", () => {
    expect(AGENTS.omp).toEqual(["omp"]);
    expect(AGENTS.pi).toEqual(["pi"]);
    expect(AGENT_NAMES).toMatchObject({ claude: "Claude Code", codex: "Codex", omp: "oh-my-pi", pi: "Pi" });
    expect(agentArgv("omp")).toEqual(["omp"]);
    expect(agentArgv("pi")).toEqual(["pi"]);
  });

  test("omp maps model, effort, speed and permissions to its own flags", () => {
    expect(argvFor({ agent: "omp" })).toEqual(["omp"]);
    expect(argvFor({ agent: "omp", model: "magpie/mify/x", effort: "high", fast: true, perm: "full" }))
      .toEqual(["omp", "--model=magpie/mify/x", "--thinking=high", "--service-tier=priority", "--auto-approve"]);
    expect(argvFor({ agent: "omp", fast: false, perm: "auto" }))
      .toEqual(["omp", "--service-tier=default", "--approval-mode=write"]);
    expect(argvFor({ agent: "omp", perm: "manual" })).toEqual(["omp", "--approval-mode=always-ask"]);
  });

  test("pi maps model and effort and has no permission or fast flag", () => {
    expect(argvFor({ agent: "pi", model: "magpie/mify/x", effort: "high", fast: true, perm: "full" }))
      .toEqual(["pi", "--model", "magpie/mify/x", "--thinking", "high"]);
  });

  test("argvFor drops an effort the chosen agent rejects", () => {
    expect(argvFor({ agent: "omp", effort: "ultra" })).toEqual(["omp"]);
    expect(argvFor({ agent: "pi", model: "a/b", effort: "auto" })).toEqual(["pi", "--model", "a/b"]);
  });

  test("argvModel reads omp and pi's model and effort flags", () => {
    expect(argvModel(["omp", "--model=a/b", "--thinking=high"])).toEqual({ model: "a/b", effort: "high" });
    expect(argvModel(["pi", "--model", "a/b", "--thinking", "low"])).toEqual({ model: "a/b", effort: "low" });
    expect(argvModel(["codex", "--no-daemon", "-m", "gpt-5", "-c", 'model_reasoning_effort="xhigh"']))
      .toEqual({ model: "gpt-5", effort: "xhigh" });
    expect(argvModel(["claude", "--model"])).toEqual({ model: null, effort: null });
    expect(argvModel(["omp", "--thinking"])).toEqual({ model: null, effort: null });
    expect(argvModel(["omp", "--model=a/b", "--thinking", "--model"])).toEqual({ model: "a/b", effort: null });
  });

  test("workerArgv starts omp and pi from a task's agent", () => {
    const input = { settings: {}, folder: "/repo", task: { agent: "omp", model: "a/b", effort: "high" } };
    expect(workerArgv(input)).toEqual(["omp", "--model=a/b", "--thinking=high"]);
    expect(workerArgv({ ...input, task: { agent: "pi", model: "a/b" } })).toEqual(["pi", "--model", "a/b"]);
  });

  test("effort is checked against the chosen agent's own levels", () => {
    const omp: Record<string, any> = {};
    setOpts(omp, { agent: "omp", effort: "off" });
    expect(omp.effort).toBe("off");
    const omp2: Record<string, any> = {};
    setOpts(omp2, { agent: "omp", effort: "persistent" });
    expect(omp2.effort).toBe("persistent");
    expect(() => setOpts({}, { agent: "claude", effort: "off" })).toThrow("effort");
    expect(() => setOpts({}, { agent: "pi", effort: "auto" })).toThrow("effort");
    expect(() => setOpts({}, { set: ["effort=auto", "agent=codex"] })).toThrow("effort");
  });

  test("older effort words stay accepted, and unrelated edits leave them alone", () => {
    const old: Record<string, any> = { agent: "claude", effort: "ultra" };
    setOpts(old, { set: ["playbook=feature"] });
    expect(old).toEqual({ agent: "claude", effort: "ultra", playbook: "feature" });
    const claude: Record<string, any> = {};
    setOpts(claude, { agent: "claude", effort: "ultra" });
    expect(claude.effort).toBe("ultra");
    const codex: Record<string, any> = {};
    setOpts(codex, { agent: "codex", effort: "none" });
    expect(codex.effort).toBe("none");
    // Switching to an agent that has no such level clears it, as Settings does.
    const toPi: Record<string, any> = { agent: "claude", effort: "ultra" };
    setOpts(toPi, { agent: "pi" });
    expect(toPi).toEqual({ agent: "pi" });
    const toClaude: Record<string, any> = { agent: "omp", effort: "persistent" };
    setOpts(toClaude, { agent: "claude" });
    expect(toClaude).toEqual({ agent: "claude" });
    // Writing an incompatible effort directly is still refused.
    expect(() => setOpts({ agent: "pi" }, { effort: "auto" })).toThrow("effort");
    expect(() => setOpts({}, { set: ["agent=codex", "effort=auto"] })).toThrow("effort");
    expect(() => setOpts({}, { set: ["effort=ultra", "agent=omp"] })).toThrow("effort");
  });

  test("unknown agents keep the legacy effort words, not every CLI's levels", () => {
    expect(effortChoices(undefined)).toContain("ultra");
    expect(effortChoices(undefined)).not.toContain("auto");
    expect(effortChoices(undefined)).not.toContain("persistent");
    expect(effortChoices("omp")).toContain("persistent");
    expect(effortChoices("pi")).not.toContain("auto");
  });
});
