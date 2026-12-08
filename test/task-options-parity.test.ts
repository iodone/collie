import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  agentArgv, agentKey, argvFor, argvModel, byLayer, setOpts, setTask, taskSettings, workerArgv, workerPick,
  type Json,
} from "../kernel/task-options.ts";
import { dependencyParts, parseDependsOn, setDependsOn } from "../kernel/task-deps.ts";
import { fit, parseLeft } from "../kernel/task-status.ts";
import { vendorPresent } from "./vendor.ts";

// The vendored collie-task is the oracle for how a task's options become an agent's command line.
const REPO = new URL("../", import.meta.url).pathname;
const ORACLE = new URL("./parity/vendor-options.py", import.meta.url).pathname;
const FOLDER = "/repo/collie";

type Case = Json & { fn: string };

function ported(item: Case): { ok?: unknown; error?: string } {
  try {
    switch (item.fn) {
      case "argv_for": return { ok: argvFor(item.pick) };
      case "argv_model": return { ok: argvModel(item.argv) };
      case "agent_key": return { ok: agentKey(item.argv) };
      case "agent_argv": return { ok: agentArgv(item.key) };
      case "worker_pick": return { ok: workerPick({ settings: item.settings ?? {}, folder: item.folder, space: item.space, task: item.task, agent: item.agent }) };
      case "worker_argv": return { ok: workerArgv({ settings: item.settings ?? {}, folder: item.folder, space: item.space, task: item.task, agent: item.agent }) };
      case "by_layer": return { ok: byLayer({ settings: item.settings ?? {}, folder: item.folder, space: item.space, section: item.section, key: item.key ?? null, value: item.value, default: item.default }) };
      case "task_settings": return { ok: taskSettings({ settings: item.settings ?? {}, folder: item.folder, space: item.space, task: item.task, argv: item.argv }) };
      case "set_task": { const task = { ...item.task }; setTask(task, item.key, item.value); return { ok: task }; }
      case "set_opts": { const task = { ...item.task }; setOpts(task, item.flags); return { ok: task }; }
      case "fit": return { ok: fit(item.text, item.n) };
      case "parse_left": return { ok: parseLeft(item.text) };
      case "dependency_parts": return { ok: dependencyParts(item.prefix, item.ref) };
      case "parse_depends_on": return { ok: parseDependsOn(item.prefix, item.text) };
      case "set_depends_on": {
        const tasks = item.tasks.map((task: Json) => ({ ...task }));
        const task = tasks.find((candidate: Json) => candidate.id === item.task_id);
        setDependsOn({ list: { prefix: item.prefix, tasks, ref: (candidate: Json) => `${item.prefix}-${candidate.id}` }, task, refs: item.refs });
        return { ok: { task, dirty: true } };
      }
      default: throw new Error(`unknown fn ${item.fn}`);
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const worker = { tasks: {}, worker: { agent: "claude", model: "sonnet", effort: "medium", perm: "auto" } };
const driver = { tasks: {}, driver: { agent: "codex", model: "gpt", effort: "high", fast: true, perm: "full" }, worker: { agent: "claude" } };
const spaces = { spaces: { sp1: { folder: FOLDER, worker: { agent: "codex", model: "space-model" } } }, everywhere: { worker: { effort: "low" } } };

const cases: Case[] = [
  // argv_for: both CLIs, every option, and the shapes that mean "nothing to say"
  { fn: "argv_for", pick: null },
  { fn: "argv_for", pick: {} },
  { fn: "argv_for", pick: { agent: "claude" } },
  { fn: "argv_for", pick: { agent: "claude", model: "sonnet", effort: "high", fast: true, perm: "auto" } },
  { fn: "argv_for", pick: { agent: "claude", perm: "bypassPermissions" } },
  { fn: "argv_for", pick: { agent: "claude", perm: "manual" } },
  { fn: "argv_for", pick: { agent: "codex" } },
  { fn: "argv_for", pick: { agent: "codex", model: "gpt", effort: "xhigh", fast: true, perm: "full" } },
  { fn: "argv_for", pick: { agent: "codex", perm: "read-only" } },
  { fn: "argv_for", pick: { agent: "codex", perm: "workspace-write" } },
  { fn: "argv_for", pick: { agent: "gemini", model: "x" } },
  { fn: "argv_for", pick: { argv: ["claude", "--resume", 7] } },
  { fn: "argv_for", pick: { argv: [] } },

  // argv_model / agent_key / agent_argv
  { fn: "argv_model", argv: ["claude", "--model", "sonnet", "--effort", "high", "--settings", "{}"] },
  { fn: "argv_model", argv: ["codex", "--no-daemon", "-m", "gpt", "-c", 'model_reasoning_effort="high"', "-c", 'service_tier="fast"'] },
  { fn: "argv_model", argv: ["codex", "-c", "model_reasoning_effort=low", "--model"] },
  { fn: "argv_model", argv: ["claude"] },
  { fn: "agent_key", argv: ["/opt/homebrew/bin/claude", "--model", "x"] },
  { fn: "agent_argv", key: "claude" },
  { fn: "agent_argv", key: "codex" },
  { fn: "agent_argv", key: "gemini" },

  // worker_pick / worker_argv: Settings' worker, the task's own options, start --agent
  { fn: "worker_pick", settings: worker, folder: FOLDER, task: {} },
  { fn: "worker_pick", settings: worker, folder: FOLDER, task: { model: "opus", effort: "max" } },
  { fn: "worker_pick", settings: worker, folder: FOLDER, task: { agent: "codex" } },
  { fn: "worker_pick", settings: worker, folder: FOLDER, task: {}, agent: "codex" },
  { fn: "worker_pick", settings: driver, folder: FOLDER, task: { fast: false } },
  { fn: "worker_pick", settings: {}, folder: FOLDER, task: {} },
  { fn: "worker_pick", settings: { worker: { argv: ["claude", "--resume", "abc"] } }, folder: FOLDER, task: {} },
  { fn: "worker_pick", settings: { worker: { argv: ["claude", "--resume", "abc"] } }, folder: FOLDER, task: { model: "opus" } },
  { fn: "worker_argv", settings: worker, folder: FOLDER, task: {} },
  { fn: "worker_argv", settings: worker, folder: FOLDER, task: { agent: "codex", effort: "low" } },
  { fn: "worker_argv", settings: driver, folder: FOLDER, task: {} },
  { fn: "worker_argv", settings: {}, folder: FOLDER, task: {} },
  { fn: "worker_argv", settings: { worker: { argv: ["claude", "--resume", "abc"] } }, folder: FOLDER, task: {} },
  { fn: "worker_argv", settings: { worker: { argv: ["claude", "--resume", "abc"] } }, folder: FOLDER, task: { effort: "high" } },
  { fn: "worker_argv", settings: spaces, folder: FOLDER, space: "sp1", task: {} },

  // set_task / set_opts: what a flag writes, and what it refuses
  { fn: "set_task", task: {}, key: "agent", value: "codex" },
  { fn: "set_task", task: { agent: "codex" }, key: "agent", value: "default" },
  { fn: "set_task", task: { agent: "codex" }, key: "agent", value: "" },
  { fn: "set_task", task: {}, key: "model", value: ' "sonnet" ' },
  { fn: "set_task", task: {}, key: "task.effort", value: "HIGH" },
  { fn: "set_task", task: {}, key: "effort", value: "wildly" },
  { fn: "set_task", task: {}, key: "fast", value: "true" },
  { fn: "set_task", task: {}, key: "fast", value: "False" },
  { fn: "set_task", task: {}, key: "fast", value: "maybe" },
  { fn: "set_task", task: {}, key: "perm", value: "auto" },
  { fn: "set_task", task: {}, key: "playbook", value: "review" },
  { fn: "set_task", task: {}, key: "nope", value: "x" },
  { fn: "set_opts", task: {}, flags: { agent: "codex", model: "gpt", effort: "low", fast: "true", perm: "full" } },
  { fn: "set_opts", task: { model: "old" }, flags: { set: ["model=new", "effort=high"] } },
  { fn: "set_opts", task: { model: "old" }, flags: { set: ["model=default"] } },
  { fn: "set_opts", task: {}, flags: { set: ["model"] } },

  // by_layer: who set a setting that differs from the default
  { fn: "by_layer", settings: spaces, folder: FOLDER, space: "sp1", section: "worker", key: null, value: true, default: false },
  { fn: "by_layer", settings: spaces, folder: FOLDER, space: "sp1", section: "worker", key: null, value: false, default: false },
  { fn: "by_layer", settings: {}, folder: FOLDER, section: "worker", key: null, value: true, default: false },
  { fn: "by_layer", settings: { everywhere: { tasks: { base: "main" } } }, folder: FOLDER, section: "tasks", key: "base", value: "main", default: "" },
  { fn: "by_layer", settings: { machines: { local: { tasks: { base: "m" } } }, here: "local" }, folder: FOLDER, section: "tasks", key: "base", value: "m", default: "" },

  // a status line cut at a word, and a time left as an agent writes it
  { fn: "fit", text: "  Fixing   the two failing tests  " },
  { fn: "fit", text: "A very long status line that goes past the limit" },
  { fn: "fit", text: "A very long status line that goes past the limit", n: 20 },
  { fn: "fit", text: "exactly forty characters in this line!!" },
  { fn: "fit", text: "supercalifragilisticexpialidociousandthensome" },
  { fn: "fit", text: "" },
  { fn: "parse_left", text: "5m" },
  { fn: "parse_left", text: "90s" },
  { fn: "parse_left", text: "1h30m" },
  { fn: "parse_left", text: "2" },
  { fn: "parse_left", text: "1.5h" },
  { fn: "parse_left", text: "soon" },
  { fn: "parse_left", text: "5x" },

  // dependencies: canonical refs, and the two refusals
  { fn: "dependency_parts", prefix: "FOLD", ref: "3" },
  { fn: "dependency_parts", prefix: "FOLD", ref: "fold-3" },
  { fn: "dependency_parts", prefix: "FOLD", ref: "WEB-2" },
  { fn: "dependency_parts", prefix: "FOLD", ref: "vm-b:HAT-12" },
  { fn: "dependency_parts", prefix: "FOLD", ref: "vm-b/HAT-12" },
  { fn: "parse_depends_on", prefix: "FOLD", text: "3, 5;WEB-2 3" },
  { fn: "parse_depends_on", prefix: "FOLD", text: "" },
  { fn: "parse_depends_on", prefix: "FOLD", text: "  " },
  { fn: "set_depends_on", prefix: "FOLD", task_id: 1, refs: ["FOLD-2"], tasks: [{ id: 1, depends_on: [] }, { id: 2, depends_on: [] }] },
  { fn: "set_depends_on", prefix: "FOLD", task_id: 1, refs: ["2", "3"], tasks: [{ id: 1, depends_on: [] }, { id: 2, depends_on: [] }, { id: 3, depends_on: ["FOLD-2"] }] },
  { fn: "set_depends_on", prefix: "FOLD", task_id: 1, refs: [], tasks: [{ id: 1, depends_on: ["FOLD-2"] }, { id: 2, depends_on: [] }] },
  { fn: "set_depends_on", prefix: "FOLD", task_id: 1, refs: ["9"], tasks: [{ id: 1, depends_on: [] }] },
  { fn: "set_depends_on", prefix: "FOLD", task_id: 1, refs: ["1"], tasks: [{ id: 1, depends_on: [] }] },
  { fn: "set_depends_on", prefix: "FOLD", task_id: 1, refs: ["2"], tasks: [{ id: 1, depends_on: [] }, { id: 2, depends_on: ["FOLD-1"] }] },

  // task_settings: the block a brief ends with
  { fn: "task_settings", settings: worker, folder: FOLDER, task: { space: "alpha" } },
  { fn: "task_settings", settings: worker, folder: FOLDER, task: { space: "alpha", model: "opus" } },
  { fn: "task_settings", settings: driver, folder: FOLDER, task: {} },
  { fn: "task_settings", settings: worker, folder: FOLDER, task: { agents: [{ argv: ["codex", "--no-daemon", "-m", "gpt"] }] } },
  { fn: "task_settings", settings: worker, folder: FOLDER, task: {}, argv: ["claude", "--model", "sonnet", "--effort", "low"] },
  { fn: "task_settings", settings: worker, folder: FOLDER, task: { base_set: true, base: "main", base_by: "space" } },
  { fn: "task_settings", settings: worker, folder: FOLDER, task: { base_set: true, base: "main" } },
  { fn: "task_settings", settings: spaces, folder: FOLDER, space: "sp1", task: {} },
];

// The vendored layer answers every case in one go; where it is not there, these cases are skipped.
const expected: { ok?: unknown; error?: string }[] = vendorPresent
  ? (() => {
    const run = spawnSync("python3", [ORACLE, `${REPO}vendor/herdr-task`], { input: JSON.stringify(cases), encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    if (run.status !== 0) throw new Error(`the vendored oracle failed: ${run.stderr}`);
    return JSON.parse(run.stdout);
  })()
  : [];

describe.skipIf(!vendorPresent)("task options and agent argv", () => {

  for (const [index, case_] of cases.entries()) {
    test(`${case_.fn} ${JSON.stringify(case_).slice(0, 90)}`, () => {
      const actual = ported(case_);
      // A refusal is compared as a refusal: the port has to fail where the vendored code fails.
      if (expected[index].error !== undefined) {
        expect(actual.error).toBeDefined();
        return;
      }
      expect(actual).toEqual(expected[index]);
    });
  }
});
