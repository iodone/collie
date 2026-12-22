import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assistantCliArgs, defaultRunner, enqueueAssistantJob, runAssistant, validateAssistantResult,
} from "../plugins/agent/assistant.ts";
import type { AssistantRunnerInput } from "../plugins/agent/assistant.ts";

const rolePromptRef = resolve(new URL("../templates/assistant.md", import.meta.url).pathname);
const paths: string[] = [];
const scratch = () => { const path = mkdtempSync(join(tmpdir(), "collie-assistant-")); paths.push(path); return path; };
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });
const job = {
  id: "ca_1", space: { primary: "alpha" },
  instruction: { role_prompt_ref: rolePromptRef, output_contract: "urn:collie:assistant-result:v1" },
};
const noop = {
  decision: {
    why: "无需动作",
    actions: [{ kind: "noop", risk_tags: [] }],
    run: { kind: "build", task_ref: null },
  },
  request: null,
  message: null,
};
const question = {
  decision: null,
  request: {
    kind: "question", prompt: "哪个仓库？", context_ref: "ca_context01",
    task_ref: null, receipt_ref: null, action_ref: null, supersedes_ref: null,
  },
  message: null,
};

describe("one-shot Assistant", () => {
  test("uses headless CLI modes with the configured model and effort", () => {
    expect(assistantCliArgs({ cli: "codex", model: "gpt-5", effort: "high" }))
      .toEqual(["exec", "--json", "-", "--model", "gpt-5", "-c", 'model_reasoning_effort="high"']);
    expect(assistantCliArgs({ cli: "claude", model: "default", effort: "medium" }))
      .toEqual(["-p", "--output-format", "json", "--strict-mcp-config", "--effort", "medium"]);
  });

  test("passes configured speed and permissions to one-shot Assistants", () => {
    expect(assistantCliArgs({ cli: "codex", fast: false, perm: "read-only" })).toEqual([
      "exec", "--json", "-", "-c", 'service_tier="default"', "-s", "read-only", "-a", "on-request",
    ]);
    expect(assistantCliArgs({ cli: "claude", fast: true, perm: "bypassPermissions" })).toEqual([
      "-p", "--output-format", "json", "--strict-mcp-config", "--settings", '{"fastMode":true}', "--dangerously-skip-permissions",
    ]);
  });

  // These integration tests exercise real timers in spawned processes, which fake timers cannot control.
  test("timeout 保留 CLI stderr 诊断", async () => {
    const pending = defaultRunner({
      command: process.execPath,
      args: ["-e", "process.stderr.write('provider waiting'); setTimeout(() => {}, 1000)"],
      input: "{}", timeoutMs: 200,
    });
    await expect(pending).rejects.toThrow("provider waiting");
  });

  test("完整最终 AssistantResult 输出后立即完成，不等待卡住的进程退出", async () => {
    const line = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(noop) } });
    const output = await runAssistant(job, { cli: "codex" }, {
      timeoutMs: 1_000,
      run: (input) => defaultRunner({
        ...input,
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify(`${line}\n`)}); setTimeout(() => {}, 10_000)`],
      }),
    });
    expect(output.result).toEqual(noop);
  });

  test("不完整的 AssistantResult 输出仍按超时失败", async () => {
    const line = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"decision":' } });
    const pending = defaultRunner({
      command: process.execPath,
      args: ["-e", `process.stdout.write(${JSON.stringify(`${line}\n`)}); setTimeout(() => {}, 10_000)`],
      input: "{}", timeoutMs: 200,
    });
    await expect(pending).rejects.toThrow("timed out");
  });

  test("one-shot 进程使用配置的受信任工作目录", async () => {
    const cwd = scratch();
    const output = await defaultRunner({
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.cwd())"], input: "", cwd,
    });
    expect(output).toBe(realpathSync(cwd));
  });

  test("passes the role and job to a fresh process and validates AssistantResult", async () => {
    const calls: AssistantRunnerInput[] = [];
    const output = await runAssistant(job, { cli: "codex", model: "default" }, {
      run: async (input) => {
        calls.push(input);
        return JSON.stringify({ ...noop, session_id: "session-1" });
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("codex");
    expect(calls[0].input).toContain("ca_1");
    expect(calls[0].input).toContain("# Assistant");
    expect(calls[0].input).toContain("AssistantResult");
    expect(calls[0].input).toContain(job.instruction.output_contract);
    expect(calls[0].timeoutMs).toBe(120_000);
    expect(output.session).toBe("session-1");
    expect(output.result).toEqual(noop);
  });

  test("names the CLI skill by its description and leaves its body to be read on demand", async () => {
    const calls: AssistantRunnerInput[] = [];
    const skill = resolve(new URL("../skills/cli/SKILL.md", import.meta.url).pathname);
    await runAssistant({ ...job, instruction: { ...job.instruction, cli_skill_ref: skill } }, { cli: "codex", model: "default" }, {
      run: async (input) => { calls.push(input); return JSON.stringify(noop); },
    });
    expect(calls[0].input).toContain("## Skills");
    expect(calls[0].input).toContain("collie-cli");
    expect(calls[0].input).toContain("Operate Collie through its CLI");
    expect(calls[0].input).toContain(skill);
    // The body stays in the file: it is read when the Assistant needs it, not carried every turn.
    expect(calls[0].input).not.toContain("## Work on a Task");
  });

  test("a Claude Code judge loads the skill from the plugin root, and lists it only without one", async () => {
    const calls: AssistantRunnerInput[] = [];
    const skill = resolve(new URL("../skills/cli/SKILL.md", import.meta.url).pathname);
    const withSkill = { ...job, instruction: { ...job.instruction, cli_skill_ref: skill } };
    const run = async (input: AssistantRunnerInput) => { calls.push(input); return JSON.stringify(noop); };
    await runAssistant(withSkill, { cli: "claude", model: "default", pluginDir: "/home/u/.config/collie" }, { run });
    expect(calls[0].args).toContain("--plugin-dir");
    expect(calls[0].args).toContain("/home/u/.config/collie");
    expect(calls[0].input).not.toContain("## Skills");
    await runAssistant(withSkill, { cli: "claude", model: "default" }, { run });
    expect(calls[1].input).toContain("## Skills");
  });

  test("parses a fenced AssistantResult from JSONL output", async () => {
    const body = "```json\n" + JSON.stringify(noop) + "\n```";
    const output = await runAssistant(job, { cli: "codex" }, {
      run: async () => `${JSON.stringify({ type: "thread.started", thread_id: "thread-1" })}\n${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: body } })}`,
    });
    expect(output.session).toBe("thread-1");
    expect(output.result).toEqual(noop);
  });

  test("同一 space 的一次性 job 串行：后一个等前一个结束", async () => {
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = enqueueAssistantJob("queue", async () => {
      order.push("a1");
      await gate.promise;
      order.push("a2");
    });
    const second = enqueueAssistantJob("queue", async () => { order.push("b"); });
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["a1", "a2", "b"]);
  });
});

describe("AssistantResult validation", () => {
  const options = { space: "alpha", at: "2026-12-03T00:00:00Z" };

  test("accepts an independent Question without kernel-owned identities", () => {
    expect(validateAssistantResult(question, options)).toEqual(question);
  });

  test("accepts a Chat-only natural message without inferring its origin", async () => {
    const message = { decision: null, request: null, message: "已记录。" };
    expect(validateAssistantResult(message, options)).toEqual(message);
    const output = await runAssistant({ ...job, origin: "event" }, { cli: "codex" }, {
      run: async () => JSON.stringify(message),
    });
    expect(output.result).toEqual(message);
  });

  test("normalizes a missing nullable key and a one-line why", () => {
    // A model that omits `message` and writes a long `why` still made a decision: the envelope's
    // spelling is repaired, and the summary is cut to the cap the schema states.
    const long = "x".repeat(160);
    const normalized = validateAssistantResult({
      decision: { why: long, actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } },
      request: null,
    }, options);
    expect(normalized.message).toBeNull();
    expect(normalized.decision?.why).toHaveLength(140);
  });

  test("rejects an all-null result and blank messages", () => {
    expect(() => validateAssistantResult({ decision: null, request: null, message: null }, options))
      .toThrow("at least one");
    expect(() => validateAssistantResult({ decision: null, request: null, message: "  \n" }, options))
      .toThrow("invalid");
  });

  test("rejects legacy lifecycle fields instead of validating Decision v1", () => {
    for (const legacy of [
      { state: "open" }, { settled: null }, { card: null }, { human_boundary: null },
      { ack: null }, { decision_ref: "dc_previous01" },
    ]) {
      expect(() => validateAssistantResult({
        ...noop, decision: { ...noop.decision, ...legacy },
      }, options)).toThrow("invalid");
    }
  });

  test("validates v2 action and Request shapes while leaving guard checks to the kernel", () => {
    expect(() => validateAssistantResult({
      ...noop, decision: { ...noop.decision, actions: [{ kind: "spawn_task", risk_tags: [] }] },
    }, options)).toThrow("invalid");
    expect(() => validateAssistantResult({
      ...question, request: { ...question.request, kind: "approval" },
    }, options)).toThrow("invalid");
  });
});
