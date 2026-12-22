import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { openStateDb } from "../plugins/state/db.ts";
import { storeRoot } from "../plugins/task/store.ts";
import { libraryPath, writeArtifacts } from "../plugins/artifacts/library.ts";
import { seedList } from "./support/store.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const paths: string[] = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "collie-task-service-")); paths.push(dir); return dir; };
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });

type Task = {
  ref: string;
  title: string;
  prompt: string;
  space: string;
  state: string;
  folder: string;
  ready_at?: number;
  started_at: number;
};

class TaskStore {
  calls: string[][] = [];
  nextReadyAt = 1_763_666_480_000;
  constructor(public task: Task, public omitFolder = false) {}

  run = async (args: string[]): Promise<unknown> => {
    this.calls.push(args);
    const [command] = args;
    if (command === "list") return [{ folder: this.task.folder, tasks: [{ ...this.task, folder: this.omitFolder ? undefined : this.task.folder }] }];
    if (command === "add") return this.task;
    if (command === "start") {
      this.task.state = "running";
      return this.task;
    }
    if (command === "edit") {
      const prompt = args.indexOf("--prompt");
      if (prompt >= 0) this.task.prompt = args[prompt + 1];
      return this.task;
    }
    if (command === "status") {
      this.task.progress = {
        text: args[2], done: Number(args[args.indexOf("--done") + 1]), left: args[args.indexOf("--left") + 1],
      };
      return this.task;
    }
    if (command === "ready") {
      this.task.state = "ready";
      this.task.ready_at = this.nextReadyAt;
      return this.task;
    }
    if (command === "accept" || command === "done") {
      this.task.state = "done";
      return this.task;
    }
    return {
      ...this.task,
      evidence: {
        summary: "评审交付",
        details: "- 已复核",
        commits: { list: [] },
        proof: { id: "proof-1", title: "review proof" },
      },
    };
  };
}

function serviceFor(store: TaskStore): CollieService {
  return new CollieService({
    stateDir: scratch(), ruleset, agent: { run: store.run },
    workspaces: { collie: { folder: "/repo" } },
  });
}

describe("service-owned Task commands", () => {
  test("status records progress and returns JSON without requiring --json", async () => {
    const store = new TaskStore({
      ref: "MIER-34", title: "Report progress", prompt: "Report", space: "collie", state: "running", folder: "/repo/collie", started_at: 1_763_664_030_000,
    });
    const service = serviceFor(store);
    const result = await service.taskCommand(["status", "MIER-34", "Fixing JSON routing", "--done", "40", "--left", "5m"]);
    const call = store.calls.find((args) => args[0] === "status")!;
    expect(call.filter((arg) => arg === "--json")).toHaveLength(1);
    expect(result.progress).toMatchObject({ text: "Fixing JSON routing", done: 40, left: "5m" });

    await service.taskCommand(["status", "MIER-34", "Already JSON", "--json"]);
    expect(store.calls.at(-1)!.filter((arg) => arg === "--json")).toHaveLength(1);
  });

  test("a live terminal whose Task is gone or has reported is killed; one that can still be worked is not", async () => {
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: scratch(), ruleset,
      agent: {
        run: async (args) => {
          calls.push(args);
          if (args[0] === "list") return [{ folder: "/repo", tasks: [
            { id: 1, key: "store#1", ref: "COLL-1", state: "running" },
            { id: 2, key: "store#2", ref: "COLL-2", state: "ready" },
            { id: 3, key: "store#3", ref: "COLL-3", state: "done" },
          ] }];
          return {};
        },
      },
      runtime: {
        run: async (file, args) => {
          calls.push([file, ...args]);
          if (args[0] === "ls") {
            return JSON.stringify({ terminals: [
              { address: "t1", state: "live" }, { address: "t2", state: "live" },
              { address: "t3", state: "finished" }, { address: "vm/t4", state: "live" },
              { address: "t5", state: "live" }, { address: "t6", state: "live" },
            ] });
          }
          if (args[0] === "get") {
            const labels: Record<string, Record<string, string>> = {
              t1: { "herdr.task": "store#1" }, t2: { "herdr.task": "gone#9" }, "vm/t4": { "herdr.task": "gone#8" },
              t5: { "herdr.task": "store#2" }, t6: { "herdr.task": "store#3" },
            };
            return JSON.stringify({ address: args[1], state: "live", labels: labels[args[1]] ?? {} });
          }
          return "{}";
        },
      },
    });

    expect(await service.reapOrphanTerminals()).toEqual(["t2", "t5", "t6"]);
    expect(calls.filter((call) => call[0] === "hc" && call[1] === "kill")).toEqual([["hc", "kill", "t2"], ["hc", "kill", "t5"], ["hc", "kill", "t6"]]);
    // An archived Task is hidden from the default list and still owns its terminals.
    expect(calls.filter((call) => call[0] === "list").map((call) => call.at(-1))).toEqual(["--json", "--archived"]);
  });

  test("no live Task terminal means the reaper never asks the adapter", async () => {
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: scratch(), ruleset,
      agent: { run: async (args) => { calls.push(args); return {}; } },
      runtime: {
        run: async (_file, args) => {
          if (args[0] === "ls") return JSON.stringify({ terminals: [{ address: "t1", state: "live" }] });
          if (args[0] === "get") return JSON.stringify({ address: "t1", state: "live", labels: { "herdr.role": "assistant" } });
          return "{}";
        },
      },
    });
    expect(await service.reapOrphanTerminals()).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("tick reaps orphans and ticks a machine whose Assistant is live here", async () => {
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: scratch(), ruleset,
      agent: {
        run: async (args) => {
          calls.push(args);
          if (args[0] === "list") return [{ folder: "/repo", tasks: [{ id: 1, key: "store#1", ref: "COLL-1", state: "running" }] }];
          return { started: [], done: [], attention: [], fired: [], retries: [] };
        },
      },
      runtime: {
        run: async (file, args) => {
          calls.push([file, ...args]);
          if (args[0] === "ls") return JSON.stringify({ terminals: [{ address: "vm/t9", state: "live" }, { address: "t2", state: "live" }] });
          if (args[0] === "get") {
            const labels: Record<string, Record<string, string>> = {
              "vm/t9": { "herdr.role": "assistant" }, t2: { "herdr.task": "gone#9" },
            };
            return JSON.stringify({ address: args[1], state: "live", labels: labels[args[1]] ?? {} });
          }
          return "{}";
        },
      },
    });

    const result = await service.tickTasks();
    expect(result.reaped).toEqual(["t2"]);
    // The far machine's own service ticks itself, asked through herdr: nothing is left for a
    // vendored tick, and no task layer is asked to run a service command.
    expect(calls).toContainEqual(["hc", "exec", "--on", "vm", "--", "collie", "service", "tick"]);
  });

  test("list is answered by the ported task layer only when a store root is given", async () => {
    const base = scratch();
    mkdirSync(join(base, "folder"), { recursive: true });
    const folder = realpathSync(join(base, "folder"));
    const store = join(base, "tasks");
    mkdirSync(store, { recursive: true });
    // A list is a row in the service's own database; a test seeds it the way the service writes it.
    const stateDir = scratch();
    seedList(storeRoot(store, openStateDb(stateDir)), folder, {
      version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2,
      tasks: [{ id: 1, title: "First", prompt: "", mode: "here", state: "todo", depends_on: [] }],
    });
    const calls: string[][] = [];
    const agent = { run: async (args: string[]) => { calls.push(args); return { tasks: [] }; } };

    const ported = new CollieService({ stateDir, ruleset, agent, taskStore: { dir: store } });
    const listed = await ported.taskCommand(["list", "--folder", folder]);
    expect(calls).toEqual([]);
    expect(listed.tasks[0].ref).toBe("FOLD-1");

    const vendored = new CollieService({ stateDir: scratch(), ruleset, agent });
    await vendored.taskCommand(["list", "--folder", folder]);
    expect(calls.at(-1)?.[0]).toBe("list");
  });

  test("every adapter call requests JSON exactly once", async () => {
    const store = new TaskStore({
      ref: "MIER-34", title: "Report progress", prompt: "Report", space: "collie", state: "running", folder: "/repo/collie", started_at: 1_763_664_030_000,
    });
    const service = serviceFor(store);
    for (const args of [
      ["list", "--folder", "/repo/collie"],
      ["show", "MIER-34", "--folder", "/repo/collie"],
      ["edit", "MIER-34", "--folder", "/repo/collie", "--prompt", "Updated"],
      ["add", "A new task", "--folder", "/repo/collie"],
      ["list", "--folder", "/repo/collie", "--json"],
    ]) {
      // add may fail on the fake store's shape; the forwarded args are what this checks.
      await service.taskCommand(args).catch(() => null);
      expect(store.calls.at(-1)!.filter((arg) => arg === "--json")).toHaveLength(1);
    }
    // Without a task store the service has no port for it: the vendored command answers, with JSON.
    await service.switchTask({ task: "MIER-34" });
    expect(store.calls.at(-1)).toEqual(["switch", "MIER-34", "--json"]);
  });

  test("remote status also requests JSON exactly once", async () => {
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: scratch(), ruleset,
      runtime: { run: async (file, args) => { calls.push(args); return JSON.stringify({ ref: "MIER-34", state: "running" }); } },
    });
    const result = await service.taskCommand(["status", "--on", "vm", "MIER-34", "Remote progress"]);
    expect(result.ref).toBe("MIER-34");
    expect(calls[0]).toEqual(["exec", "--on", "vm", "--", "collie", "task", "status", "MIER-34", "Remote progress", "--json"]);
  });

  test("ready adopts an orphan Task and is idempotent by task_ref + ready_at", async () => {
    const store = new TaskStore({
      ref: "MIER-14", title: "Review MR", prompt: "Review", space: "collie", state: "running", folder: "/repo/miergo", started_at: 1_763_664_030_000,
    });
    const service = serviceFor(store);
    const args = ["ready", "MIER-14", "--folder", "/repo/miergo", "--summary", "Ready", "--details", "- Checked", "--proof", "proof-1"];
    const first = await service.taskCommand(args);
    const second = await service.taskCommand(args);

    expect(store.calls.find((call) => call[0] === "ready")!.filter((arg) => arg === "--json")).toHaveLength(1);
    expect(first.receipt.id).toBe(second.receipt.id);
    expect(service.ledger.receipts).toHaveLength(1);
    expect(store.calls.filter((call) => call[0] === "ready")).toHaveLength(1);
    expect(service.ledger.decisions[0].run.task_ref).toBe("MIER-14");
    expect(service.ledger.receipts[0].task.state_changed_at).toBe(new Date(store.nextReadyAt).toISOString());
    expect(service.inboxShow({ item: "MIER-14" }).decision_id).toBe(first.decision.id);
    expect(service.receiptList("MIER-14")).toHaveLength(1);
    expect(service.receiptList("MIER-14")[0].number).toBe(1);
    expect(service.receiptShow(first.receipt.id).number).toBe(1);
    // A second report from the task layer: an input whose body is the receipt.
    service.ledger.append("input", {
      id: "rc_1234567890abcdef", source: "collie", key: "rc_1234567890abcdef",
      content: JSON.stringify({
        ...first.receipt,
        id: "rc_1234567890abcdef",
        received_at: new Date(Date.parse(first.receipt.received_at) + 1000).toISOString(),
        task: { ...first.receipt.task, id: "OTHER-1" },
      }),
    });
    expect(service.receiptList("MIER-14")[0].number).toBe(1);
    expect(service.receiptList("OTHER-1")[0].number).toBe(2);
    expect(service.receiptList().map((receipt) => receipt.number)).toEqual([2, 1]);
  });

  test("reconcileReadyReceipts recovers a ready Task once after restart", async () => {
    const store = new TaskStore({
      ref: "MIER-14", title: "Review MR", prompt: "Review", space: "collie", state: "ready", folder: "/repo/miergo",
      ready_at: 1_763_666_480_000, started_at: 1_763_664_030_000,
    }, true);
    const service = serviceFor(store);
    await service.reconcileReadyReceipts();
    await service.reconcileReadyReceipts();

    expect(service.ledger.receipts).toHaveLength(1);
    expect(store.calls.filter((call) => call[0] === "ready")).toHaveLength(0);
  });

  test("tickTasks recovers a post-startup ready round and deduplicates collection", async () => {
    const store = new TaskStore({
      ref: "MIER-14", title: "Review MR", prompt: "Review", space: "collie", state: "running", folder: "/repo/miergo", started_at: 1_763_664_030_000,
    }, true);
    const service = new CollieService({
      stateDir: scratch(), ruleset, agent: { run: store.run },
      workspaces: { collie: { folder: "/repo" } },
      runtime: { run: async () => JSON.stringify({ terminals: [] }) },
    });
    await service.reconcileReadyReceipts();
    expect(service.ledger.receipts).toHaveLength(0);

    store.task.state = "ready";
    store.task.ready_at = 1_763_666_480_000;
    await service.tickTasks();
    expect(service.ledger.receipts).toHaveLength(1);

    const receipt = service.ledger.receipts[0];
    await service.acceptReceipt(receipt.decision_ref, { ...receipt, id: "rc_0000000000000001" }, store.task.folder);
    expect(service.ledger.receipts).toHaveLength(1);
  });

  test("ready noop keeps the Task ready without a restart loop", async () => {
    const store = new TaskStore({
      ref: "MIER-14", title: "Review MR", prompt: "Review", space: "collie", state: "running", folder: "/repo/miergo", started_at: 1_763_664_030_000,
    });
    const service = new CollieService({
      stateDir: scratch(), ruleset, agent: { run: store.run },
      workspaces: { collie: { folder: "/repo" } },
      decide: () => ({ decision: { why: "等待人验收", actions: [{ kind: "noop", risk_tags: [] }],
        run: { kind: "build", task_ref: "MIER-14" } }, request: null, message: null }),
    });
    const result = await service.taskCommand(["ready", "MIER-14", "--folder", "/repo/miergo", "--json"]);
    expect(result.decision.actions[0].kind).toBe("noop");
    expect(store.task.state).toBe("ready");
    expect(service.ledger.asks).toEqual([]);
    await service.reconcileReadyReceipts();
    expect(service.ledger.receipts).toHaveLength(1);
  });

  test("two ready rounds keep independent Receipts for the same Task", async () => {
    const store = new TaskStore({
      ref: "MIER-14", title: "Review MR", prompt: "Review", space: "collie", state: "running", folder: "/repo/miergo", started_at: 1_763_664_030_000,
    });
    const service = serviceFor(store);
    await service.taskCommand(["ready", "MIER-14", "--folder", "/repo/miergo", "--json"]);
    store.task.state = "running";
    store.nextReadyAt = 1_763_700_000_000;
    await service.taskCommand(["ready", "MIER-14", "--folder", "/repo/miergo", "--json"]);

    expect(service.ledger.receipts).toHaveLength(2);
    expect(new Set(service.ledger.receipts.map((receipt) => receipt.task.id)).size).toBe(1);
    expect(new Set(service.ledger.receipts.map((receipt) => receipt.task.state_changed_at)).size).toBe(2);
  });

  test("add and start adopt before execution; accept writes a Reply and Task done", async () => {
    const store = new TaskStore({
      ref: "TASK-1", title: "Prepare release", prompt: "Prepare", space: "collie", state: "todo", folder: "/repo/project", started_at: 1_763_664_030_000,
    });
    const service = serviceFor(store);
    await service.taskCommand(["add", "Prepare release", "--folder", "/repo/project", "--space", "collie", "--json"]);
    expect(service.ledger.decisions).toHaveLength(1);

    await service.taskCommand(["start", "TASK-1", "--folder", "/repo/project", "--space", "collie", "--json"]);
    expect(store.task.state).toBe("running");
    expect(store.calls.at(-1)).toEqual(["start", "TASK-1", "--folder", "/repo/project", "--space", "collie", "--json"]);

    await service.taskCommand(["ready", "TASK-1", "--folder", "/repo/project", "--json"]);
    const before = service.ledger.history("decision").length;
    const accepted = await service.taskCommand(["accept", "TASK-1", "--folder", "/repo/project", "--json"]);
    expect(accepted.reply.reply.option).toBe("accept");
    expect(store.task.state).toBe("done");
    expect(service.ledger.history("decision")).toHaveLength(before);
    expect(accepted.decision_id).toMatch(/^dc_/);
  });

  test("edit passes through without creating a Decision or changing lifecycle state", async () => {
    const store = new TaskStore({
      ref: "TASK-1", title: "Prepare release", prompt: "Prepare", space: "collie", state: "todo", folder: "/repo/project", started_at: 1_763_664_030_000,
    });
    const service = serviceFor(store);
    await service.taskCommand(["edit", "TASK-1", "--prompt", "Ship it", "--folder", "/repo/project", "--json"]);
    expect(store.calls).toEqual([["edit", "TASK-1", "--prompt", "Ship it", "--folder", "/repo/project", "--json"]]);
    expect((await service.taskCommand(["show", "TASK-1", "--folder", "/repo/project", "--json"])).prompt).toBe("Ship it");
    expect(service.ledger.decisions).toHaveLength(0);
    expect(store.task.state).toBe("todo");
  });

  test("status is aggregated by service and restart runs in the service", async () => {
    const runtimeCalls: { file: string; args: string[] }[] = [];
    const home = scratch();
    const before = process.env.HOME;
    process.env.HOME = home;
    mkdirSync(join(home, ".config", "herdr-core", "templates"), { recursive: true });
    try {
      const service = new CollieService({
        stateDir: scratch(), ruleset,
        runtime: { run: async (file, args) => {
          runtimeCalls.push({ file, args });
          if (args[0] === "server") return JSON.stringify({ ok: true });
          if (file === "herdr-app") return JSON.stringify({ layout: "collie" });
          if (file === "hc" && args[0] === "get") {
            return JSON.stringify({ address: args[1], state: "live", cwd: "/repo", labels: { "herdr.role": "assistant", "herdr.space": "collie", "herdr.tab": "tab1" } });
          }
          if (file === "hc" && args[0] === "run") return JSON.stringify({ address: "t-new" });
          if (file === "hc" && args[0] === "read") return "";
          return JSON.stringify({ terminals: [{ address: "t1", state: "live", labels: { "herdr.role": "assistant", "herdr.space": "collie" } }] });
        } },
      });
      const status = await service.status();
      expect(status.assistants).toEqual([{ address: "t1", state: "live", space: "collie" }]);
      const restarted = await service.restartAssistant({ terminal: "t-old", argv: ["claude"], resume: true });
      expect(restarted.terminal).toBe("t-new");
      // The restart is the service's own: no Python, and the resumed argv goes in as it is, plus the
      // plugin root so Claude Code loads the Collie skills.
      expect(runtimeCalls.some((call) => call.file === "python3")).toBe(false);
      const started = runtimeCalls.find((call) => call.args[0] === "run")!;
      expect(started.args.join(" ")).toContain("-- sh -c");
      expect(started.args).toContain("claude");
      expect(started.args.slice(-2)).toEqual(["--plugin-dir", join(home, ".config", "collie")]);
      expect(runtimeCalls.some((call) => call.args[0] === "kill" && call.args[1] === "t-old")).toBe(true);
    } finally {
      if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    }
  });

  test("ordinary Assistant restart builds argv from saved model settings", async () => {
    const runtimeCalls: { file: string; args: string[] }[] = [];
    const home = scratch();
    const before = process.env.HOME;
    process.env.HOME = home;
    mkdirSync(join(home, ".config", "herdr-core", "templates"), { recursive: true });
    let written = "";
    try {
      const service = new CollieService({
        stateDir: scratch(), ruleset,
        assistant: { settings: { everywhere: { assistant: {
          cli: "codex", model: "gpt-5", effort: "xhigh", fast: true, perm: "full",
        } } } },
        runtime: { run: async (file, args) => {
          runtimeCalls.push({ file, args });
          if (file === "hc" && args[0] === "get") return JSON.stringify({ labels: { "herdr.space": "collie", "herdr.tab": "tab1" }, cwd: "/repo" });
          if (file === "hc" && args[0] === "run") {
            written = readFileSync(join(home, ".config", "herdr-core", "templates", `${args.at(-1)}.md`), "utf8");
            return JSON.stringify({ address: "t-new" });
          }
          if (file === "hc" && args[0] === "ls") return JSON.stringify({ terminals: [] });
          return "{}";
        } },
      });
      await service.restartAssistant({ terminal: "t-old" });
      // The one-off template's command is the saved settings' argv, as a shell line.
      expect(written).toContain("codex --no-daemon -m gpt-5");
      expect(written).toContain('model_reasoning_effort="xhigh"');
      expect(written).toContain('service_tier="fast"');
      expect(written).toContain("--dangerously-bypass-approvals-and-sandbox");
      expect(runtimeCalls.some((call) => call.file === "python3")).toBe(false);
    } finally {
      if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    }
  });

  test("adopt reads Task facts through service and switch uses the private adapter", async () => {
    const store = new TaskStore({
      ref: "TASK-1", title: "Prepare release", prompt: "Prepare", space: "collie", state: "todo", folder: "/repo/project", started_at: 1_763_664_030_000,
    });
    const service = serviceFor(store);
    const adopted = await service.inboxAdopt({ space: "collie", task_ref: "TASK-1", folder: "/repo/project", kind: "verify" });
    expect(adopted.item_ref).toBe("TASK-1");
    expect(store.calls[0]).toEqual(["show", "TASK-1", "--folder", "/repo/project", "--json"]);

    const switched = await service.switchTask({ task: "TASK-1", argv: ["--folder", "/repo/project", "--argv", "[\"claude\"]", "--json"] });
    expect(switched.ref).toBe("TASK-1");
    expect(store.calls.at(-1)).toEqual(["switch", "TASK-1", "--folder", "/repo/project", "--argv", "[\"claude\"]", "--json"]);
  });

  test("Artifact commands are the service's own, and an unknown one is refused without python", async () => {
    const calls: { file: string; args: string[]; cwd?: string; env?: Record<string, string> }[] = [];
    const home = scratch();
    const folder = join(home, "project");
    const store = join(home, "artifacts");
    mkdirSync(folder, { recursive: true });
    mkdirSync(store, { recursive: true });
    // Artifacts are rows in the service's own database, under the slug the store resolves.
    const stateDir = scratch();
    const seeded = openStateDb(stateDir);
    writeArtifacts(seeded, store, folder, libraryPath(seeded, store, folder, home).slug, [
      { id: "art-1", title: "Costs", version: 2, at: 1_763_664_030_000, versions: [{ v: 2, at: 1_763_664_030_000 }] },
    ]);
    seeded.close();
    const service = new CollieService({
      stateDir, ruleset,
      runtime: { run: async (file, args, options) => {
        calls.push({ file, args, cwd: options?.cwd, env: options?.env });
        return file === "hc" ? "{\"artifacts\":[]}" : "{\"id\":\"art-1\"}";
      } },
    });
    // The store's slug is a folder's path under the person's home: the sandbox is that home.
    const before = process.env.HOME;
    process.env.HOME = home;
    try {
      // What only reads the store is answered here, in the service's own words.
      const local = await service.artifactCommand(["list", "--json"], folder, { COLLIE_ARTIFACTS_HOME: store });
      expect(local.text).toContain('"id": "art-1"');
      expect(calls.some((call) => call.file === "python3")).toBe(false);

      // Nothing is left on the mod's runtime adapter: a command it does not know is refused here,
      // and no interpreter is started for it.
      await expect(service.artifactCommand(["nonsense"], folder, { HC_TERMINAL_ID: "t90" })).rejects.toThrow("unknown command");
      expect(calls.some((call) => call.file === "python3")).toBe(false);

      const remote = await service.artifactCommand(["--on", "vm", "list", "--json"]);
      expect(remote.text).toBe("{\"artifacts\":[]}");
      expect(calls.at(-1)).toEqual({ file: "hc", args: ["exec", "--on", "vm", "--", "collie", "artifact", "list", "--json"] });
    } finally {
      if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    }
  });

  test("tickTasks schedules locally and through remote services", async () => {
    const store = new TaskStore({
      ref: "TASK-1", title: "Prepare release", prompt: "Prepare", space: "collie", state: "todo", folder: "/repo/project", started_at: 1_763_664_030_000,
    });
    const runtimeCalls: string[][] = [];
    const service = new CollieService({
      stateDir: scratch(), ruleset, agent: { run: store.run },
      runtime: {
        run: async (file, args) => {
          runtimeCalls.push([file, ...args]);
          // `hc ls` carries no labels, so each live terminal is read.
          if (args[0] === "ls") return JSON.stringify({ terminals: [{ address: "vm/t1", state: "live" }] });
          if (args[0] === "get") return JSON.stringify({ address: args[1], state: "live", labels: { "herdr.role": "assistant" } });
          return "{}";
        },
      },
    });
    await service.tickTasks();
    // Every pass the vendored tick ran is the service's own now, so it is not asked for at all; the
    // far machine's own service is asked through herdr.
    expect(store.calls.some((call) => call[0] === "tick")).toBe(false);
    expect(runtimeCalls).toContainEqual(["hc", "exec", "--on", "vm", "--", "collie", "service", "tick"]);
  });

  test("list and show stay read-only without creating Decisions", async () => {
    const store = new TaskStore({
      ref: "TASK-1", title: "Prepare release", prompt: "Prepare", space: "collie", state: "running", folder: "/repo/project", started_at: 1_763_664_030_000,
    });
    const service = serviceFor(store);
    await service.taskCommand(["list", "--all", "--json"]);
    await service.taskCommand(["show", "TASK-1", "--folder", "/repo/project", "--json"]);
    expect(service.ledger.decisions).toHaveLength(0);
  });
});
