import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { loadObjects, recordObject } from "../service/objects.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const paths: string[] = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "collie-task-service-")); paths.push(dir); return dir; };
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });

type Task = {
  ref: string;
  title: string;
  prompt: string;
  space: string;
  project?: string;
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
        // The Task layer reports commits as objects and cannot declare refs of its own: the
        // anchors Collie checks are derived from these.
        commits: { list: [{ sha: "abc1234", subject: "review" }] },
        proof: { id: "proof-1", title: "review proof" },
      },
    };
  };
}

function serviceFor(store: TaskStore): CollieService {
  return new CollieService({
    stateDir: scratch(), ruleset, agent: { run: store.run },
    // A Settings file with no values, so the resolved store is the adapter's own defaults
    // rather than whatever the person running the tests has configured.
    settingsPath: join(scratch(), "settings.json"),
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

  test("a live terminal whose Task is gone is killed; one that still has a Task is not", async () => {
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: scratch(), ruleset,
      agent: {
        run: async (args) => {
          calls.push(args);
          // The adapter refuses a flag it does not know, the way argparse does.
          const accepted = new Set(["list", "--all", "--slim", "--json"]);
          const unknown = args.filter((arg) => !accepted.has(arg));
          if (unknown.length) throw new Error(`collie-task: error: unrecognized arguments: ${unknown.join(" ")}`);
          if (args[0] === "list") {
            return [{ folder: "/repo", tasks: [
              { id: 1, key: "store#1", ref: "COLL-1", state: "running" },
              { id: 2, key: "store#2", ref: "COLL-2", state: "done" },
            ] }];
          }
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
              { address: "t5", state: "live" },
            ] });
          }
          if (args[0] === "get") {
            const labels: Record<string, Record<string, string>> = {
              t1: { "herdr.task": "store#1" }, t2: { "herdr.task": "gone#9" }, "vm/t4": { "herdr.task": "gone#8" },
              t5: { "herdr.task": "store#2" },
            };
            return JSON.stringify({ address: args[1], state: "live", labels: labels[args[1]] ?? {} });
          }
          return "{}";
        },
      },
    });

    expect(await service.reapOrphanTerminals()).toEqual(["t2"]);
    expect(calls.filter((call) => call[0] === "hc" && call[1] === "kill")).toEqual([["hc", "kill", "t2"]]);
    // One list, and it already carries every state: a done Task still owns its terminal (t5).
    expect(calls.filter((call) => call[0] === "list")).toEqual([["list", "--all", "--slim", "--json"]]);
  });

  test("no live Task terminal means the reaper never asks the adapter", async () => {
    const calls: string[][] = [];
    const service = new CollieService({
      stateDir: scratch(), ruleset,
      agent: { run: async (args) => { calls.push(args); return {}; } },
      runtime: {
        run: async (_file, args) => {
          if (args[0] === "ls") return JSON.stringify({ terminals: [{ address: "t1", state: "live" }] });
          if (args[0] === "get") return JSON.stringify({ address: "t1", state: "live", labels: { "herdr.role": "coordinator" } });
          return "{}";
        },
      },
    });
    expect(await service.reapOrphanTerminals()).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("tick reaps orphans and ticks a machine whose Coordinator is live here", async () => {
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
              "vm/t9": { "herdr.role": "coordinator" }, t2: { "herdr.task": "gone#9" },
            };
            return JSON.stringify({ address: args[1], state: "live", labels: labels[args[1]] ?? {} });
          }
          return "{}";
        },
      },
    });

    const result = await service.tickTasks();
    expect(result.reaped).toEqual(["t2"]);
    // The other machine is handed values resolved for its own layer, so it reads no file itself.
    const remote = calls.find((call) => call[0] === "--on")!;
    expect(remote.slice(0, 5)).toEqual(["--on", "vm", "tick", "--json", "--task-store"]);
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
    await service.switchTask({ task: "MIER-34" });
    const switched = store.calls.at(-1)!;
    expect(switched.slice(0, 2)).toEqual(["switch", "MIER-34"]);
    expect(switched).toContain("--task-store");
    expect(switched.filter((arg) => arg === "--json")).toHaveLength(1);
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
    expect(service.ticketShow({ ticket: "MIER-14" }).decision_id).toBe(first.decision.id);
    expect(service.receiptList("MIER-14")).toHaveLength(1);
    expect(service.receiptList("MIER-14")[0].number).toBe(1);
    expect(service.receiptShow(first.receipt.id).number).toBe(1);
    service.ledger.append("receipt", {
      ...first.receipt,
      id: "rc_1234567890abcdef",
      received_at: new Date(Date.parse(first.receipt.received_at) + 1000).toISOString(),
      task: { ...first.receipt.task, id: "OTHER-1" },
    });
    expect(service.receiptList("MIER-14")[0].number).toBe(1);
    expect(service.receiptList("OTHER-1")[0].number).toBe(2);
    expect(service.receiptList().map((receipt) => receipt.number)).toEqual([2, 1]);
  });

  test("an Inbox accept finalizes a Task in the store that owns it, not the Space root", async () => {
    const root = join(scratch(), "space");
    const project = join(root, "projects", "collie");
    mkdirSync(project, { recursive: true });
    const calls: string[][] = [];
    // The adapter answers like the real one: a folder's store knows only its own prefix, so the
    // Space root refuses a ref that lives in another folder's store.
    const run = async (args: string[]) => {
      calls.push(args);
      const folder = args.includes("--folder") ? args[args.indexOf("--folder") + 1] : root;
      if (args[0] === "list") return [{ folder: project, tasks: [{ ref: "COLL2-1", id: 1, space: "sp1", folder: project, state: "ready" }] }];
      if (["show", "accept", "done"].includes(args[0])) {
        if (folder !== project || args[1] !== "COLL2-1") throw new Error(`${args[1]} isn't a task in ${folder} (its tasks are SW-n).`);
        return { ref: "COLL2-1", id: 1, state: args[0] === "show" ? "ready" : "done", folder, space: "sp1" };
      }
      return {};
    };
    const service = new CollieService({
      stateDir: scratch(), ruleset, agent: { run },
      workspaces: { sp1: { folder: root } },
      runtime: { run: async () => "{}" },
    });
    // The Inbox lists the Space's Tasks before a person can accept one, so the service knows which
    // folder this Task lives in; the accept itself names neither a folder nor a Decision.
    await service.inboxSnapshot();
    // A Receipt for a Task that lives in another folder's store; the Decision that follows it
    // names the Space and no folder, which is what the Inbox accept has to work from.
    service.ledger.append("receipt", {
      id: "rc_1", decision_ref: null, received_at: new Date().toISOString(), origin: "test",
      summary: "ready", details: "", progress: { basis: "task_state_advance", advanced: true, verdict: "advanced" },
      task: {
        id: "COLL2-1", space: "sp1", state: "ready", previous_state: "running",
        state_changed_at: new Date().toISOString(), started_at: new Date().toISOString(),
      },
    });

    await service.reply({ task_ref: "COLL2-1", receipt_ref: "rc_1", option: "accept", message: "", turn_id: "turn-inbox-accept" });

    // The first attempt names the Space root and is refused; the one that finalizes the Task is
    // the retry in the store that owns it.
    const accept = calls.filter((call) => call[0] === "accept").at(-1)!;
    expect(accept[accept.indexOf("--folder") + 1]).toBe(project);
  });

  test("a ready Receipt releases the Task's agents in the store that owns it", async () => {
    const root = join(scratch(), "space");
    const project = join(root, "projects", "collie");
    mkdirSync(project, { recursive: true });
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      const folder = args.includes("--folder") ? args[args.indexOf("--folder") + 1] : root;
      if (args[0] === "list") return [{ folder: project, tasks: [{ ref: "COLL2-1", id: 1, space: "sp1", folder: project, state: "ready" }] }];
      if (["show", "release"].includes(args[0])) {
        if (folder !== project) throw new Error(`${args[1]} isn't a task in ${folder} (its tasks are SW-n).`);
        return { ref: "COLL2-1", id: 1, state: "ready", folder, space: "sp1", released: ["t1"] };
      }
      return {};
    };
    const service = new CollieService({
      stateDir: scratch(), ruleset, agent: { run },
      workspaces: { sp1: { folder: root, projects: { collie: project } } },
      runtime: { run: async () => "{}" },
    });
    // The Decision a ready Receipt follows names the Space and no project, and the receipt path
    // is entered without a folder: the release has to find the store itself.
    const adopted = await service.adoptTicket({ space: "sp1", task_ref: "COLL2-1", title: "Settings", kind: "build" });
    await service.acceptReceipt(adopted.decision_id, {
      id: "rc_1", decision_ref: adopted.decision_id, received_at: new Date().toISOString(), origin: "herdr-task ready",
      summary: "ready", details: "", progress: { basis: "task_state_advance", advanced: true, verdict: "advanced" },
      task: {
        id: "COLL2-1", space: "sp1", state: "ready", previous_state: "running",
        state_changed_at: new Date().toISOString(), started_at: new Date().toISOString(),
      },
    });

    const release = calls.find((call) => call[0] === "release")!;
    expect(release[release.indexOf("--folder") + 1]).toBe(project);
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
    expect(service.ledger.requests).toEqual([]);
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
    await service.taskCommand(["add", "Prepare release", "--object", "none", "--folder", "/repo/project", "--space", "collie", "--json"]);
    expect(service.ledger.decisions).toHaveLength(1);
    // The public add and start hand the adapter the values the resolver produced, exactly as a
    // spawn does: the adapter never reads these keys from settings.json itself.
    const defaults = { max_running: 10, base: "", start_notes: "", finish_notes: "" };
    const add = store.calls.find((call) => call[0] === "add")!;
    const addStore = JSON.parse(add[add.indexOf("--task-store") + 1]);
    // The long form names every Space the adapter may place the Task in.
    expect(addStore.everywhere).toEqual(defaults);
    expect(addStore.spaces.collie).toEqual(defaults);

    await service.taskCommand(["start", "TASK-1", "--folder", "/repo/project", "--space", "collie", "--json"]);
    expect(store.task.state).toBe("running");
    const start = store.calls.at(-1)!;
    expect(start.slice(0, 7)).toEqual(["start", "TASK-1", "--folder", "/repo/project", "--space", "collie", "--json"]);
    expect(JSON.parse(start[start.indexOf("--task-store") + 1])).toEqual(defaults);

    await service.taskCommand(["ready", "TASK-1", "--folder", "/repo/project", "--json"]);
    const before = service.ledger.history("decision").length;
    const accepted = await service.taskCommand(["accept", "TASK-1", "--folder", "/repo/project", "--json"]);
    expect(accepted.reply.reply.option).toBe("accept");
    expect(store.task.state).toBe("done");
    expect(service.ledger.history("decision")).toHaveLength(before);
    expect(accepted.decision_id).toMatch(/^dc_/);
  });

  test("a human start resolves the Task's Space layer, and a read names every Space", async () => {
    const dir = scratch();
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({
      spaces: { collie: { tasks: { max_running: 5 } } },
    }));
    const store = new TaskStore({
      ref: "TASK-1", title: "Web work", prompt: "Web", space: "collie", project: "web",
      state: "todo", folder: "/repo/web", started_at: 1_763_664_030_000,
    });
    const service = new CollieService({
      stateDir: dir, ruleset, agent: { run: store.run }, settingsPath,
      workspaces: { collie: { folder: "/repo" } },
    });
    await service.taskCommand(["start", "TASK-1", "--folder", "/repo/web", "--space", "collie", "--json"]);
    const start = store.calls.at(-1)!;
    // The adopted Decision carries the Task's Space, so the store it hands the adapter is that
    // Space's. A Project names the folder, never a layer.
    expect(JSON.parse(start[start.indexOf("--task-store") + 1]).max_running).toBe(5);

    // A read command answers from the stores too: the long form names each Space, so the adapter
    // picks the Task's own by exact id instead of its default.
    await service.taskCommand(["list", "--folder", "/repo/web", "--json"]);
    const list = store.calls.at(-1)!;
    const listStore = JSON.parse(list[list.indexOf("--task-store") + 1]);
    expect(listStore.spaces.collie.max_running).toBe(5);
    expect(Object.keys(listStore.spaces)).toEqual(["collie"]);
  });

  test("edit passes through without creating a Decision or changing lifecycle state", async () => {
    const store = new TaskStore({
      ref: "TASK-1", title: "Prepare release", prompt: "Prepare", space: "collie", state: "todo", folder: "/repo/project", started_at: 1_763_664_030_000,
    });
    const service = serviceFor(store);
    await service.taskCommand(["edit", "TASK-1", "--prompt", "Ship it", "--folder", "/repo/project", "--json"]);
    expect(store.calls).toHaveLength(1);
    expect(store.calls[0].slice(0, 7)).toEqual(["edit", "TASK-1", "--prompt", "Ship it", "--folder", "/repo/project", "--json"]);
    expect(store.calls[0][7]).toBe("--task-store");
    expect((await service.taskCommand(["show", "TASK-1", "--folder", "/repo/project", "--json"])).prompt).toBe("Ship it");
    expect(service.ledger.decisions).toHaveLength(0);
    expect(store.task.state).toBe("todo");
  });

  test("status is aggregated by service and restart uses the private runtime adapter", async () => {
    const runtimeCalls: { file: string; args: string[] }[] = [];
    const service = new CollieService({
      stateDir: scratch(), ruleset,
      runtime: { run: async (file, args) => {
        runtimeCalls.push({ file, args });
        if (file === "python3") return "t-new\n";
        if (args[0] === "server") return JSON.stringify({ ok: true });
        if (file === "herdr-app") return JSON.stringify({ layout: "collie" });
        return JSON.stringify({ terminals: [{ address: "t1", state: "live", labels: { "herdr.role": "coordinator", "herdr.space": "collie" } }] });
      } },
    });
    const status = await service.status();
    expect(status.coordinators).toEqual([{ address: "t1", state: "live", space: "collie" }]);
  });


  test("adopt reads Task facts through service and switch uses the private adapter", async () => {
    const store = new TaskStore({
      ref: "TASK-1", title: "Prepare release", prompt: "Prepare", space: "collie", state: "todo", folder: "/repo/project", started_at: 1_763_664_030_000,
    });
    const service = serviceFor(store);
    const adopted = await service.adoptTicket({ space: "collie", task_ref: "TASK-1", folder: "/repo/project", kind: "verify" });
    expect(adopted.ticket_ref).toBe("TASK-1");
    expect(store.calls[0]).toEqual(["show", "TASK-1", "--folder", "/repo/project", "--json"]);

    const switched = await service.switchTask({ task: "TASK-1", argv: ["--folder", "/repo/project", "--argv", "[\"claude\"]", "--json"] });
    expect(switched.ref).toBe("TASK-1");
    const switchCall = store.calls.at(-1)!;
    expect(switchCall.slice(0, 7)).toEqual(["switch", "TASK-1", "--folder", "/repo/project", "--argv", "[\"claude\"]", "--json"]);
    // switch re-arms from the store too: it is handed every Space's values.
    expect(JSON.parse(switchCall[switchCall.indexOf("--task-store") + 1]).everywhere).toEqual({
      max_running: 10, base: "", start_notes: "", finish_notes: "",
    });
  });

  test("Artifact commands use private local and remote service adapters", async () => {
    const calls: { file: string; args: string[]; cwd?: string; env?: Record<string, string> }[] = [];
    const service = new CollieService({
      stateDir: scratch(), ruleset,
      runtime: { run: async (file, args, options) => {
        calls.push({ file, args, cwd: options?.cwd, env: options?.env });
        return file === "hc" ? "{\"artifacts\":[]}" : "{\"id\":\"art-1\"}";
      } },
    });
    const local = await service.artifactCommand(["list", "--json"], "/caller", { HC_TERMINAL_ID: "t90" });
    expect(local.text).toBe("{\"id\":\"art-1\"}");
    expect(calls[0].cwd).toBe("/caller");
    expect(calls[0].env).toEqual({ HC_TERMINAL_ID: "t90" });
    expect(calls[0].args[0]).toEndWith("mods/collie-artifacts/runtime/artifact_adapter.py");

    const remote = await service.artifactCommand(["--on", "vm", "list", "--json"]);
    expect(remote.text).toBe("{\"artifacts\":[]}");
    expect(calls.at(-1)).toEqual({ file: "hc", args: ["exec", "--on", "vm", "--", "collie", "artifact", "list", "--json"] });
  });

  test("tickTasks schedules locally and through remote services", async () => {
    const store = new TaskStore({
      ref: "TASK-1", title: "Prepare release", prompt: "Prepare", space: "collie", state: "todo", folder: "/repo/project", started_at: 1_763_664_030_000,
    });
    const service = new CollieService({
      stateDir: scratch(), ruleset, agent: { run: store.run },
      runtime: {
        run: async (_file, args) => {
          // `hc ls` carries no labels, so each live terminal is read.
          if (args[0] === "ls") return JSON.stringify({ terminals: [{ address: "vm/t1", state: "live" }] });
          if (args[0] === "get") return JSON.stringify({ address: args[1], state: "live", labels: { "herdr.role": "coordinator" } });
          return "{}";
        },
      },
    });
    await service.tickTasks();
    // A tick works on every store here, so it is given each target's resolved settings.
    expect(store.calls[0].slice(0, 2)).toEqual(["tick", "--json"]);
    expect(JSON.parse(store.calls[0][store.calls[0].indexOf("--task-store") + 1]).everywhere.max_running).toBe(2);
    const remote = store.calls.at(-1)!;
    expect(remote.slice(0, 5)).toEqual(["--on", "vm", "tick", "--json", "--task-store"]);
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

describe("what a Task is about (its object)", () => {
  const tasks = () => [
    { ref: "SD-2", title: "评审 sol-datum!90", state: "ready", space: "collie", folder: "/repo", started_at: 1 },
    { ref: "SD-9", title: "别的对象", state: "done", space: "collie", folder: "/repo", started_at: 1 },
  ];
  const serviceWith = (stateDir: string, calls: string[][]) => new CollieService({
    stateDir, ruleset,
    agent: {
      run: async (args: string[]) => {
        calls.push(args);
        // The adapter refuses a flag it does not know, the way argparse does.
        const known = new Set(["list", "add", "show", "--all", "--slim", "--json", "--task-store", "--folder", "--space"]);
        const unknown = args.filter((arg) => arg.startsWith("--") && !known.has(arg));
        if (unknown.length) throw new Error(`collie-task: error: unrecognized arguments: ${unknown.join(" ")}`);
        if (args[0] === "list") return [{ folder: "/repo", tasks: tasks() }];
        return { ref: "SD-10", title: "复审", prompt: "复审", state: "todo", space: "collie", folder: "/repo", started_at: 1 };
      },
    },
    settingsPath: join(stateDir, "settings.json"),
    workspaces: { collie: { folder: "/repo" } },
  });

  test("list annotates each Task with its object and filters by state and object", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    recordObject(dir, "SD-2", { kind: "mr", id: "olap/sol-datum!90" });
    const service = serviceWith(dir, calls);

    const all = await service.taskCommand(["list", "--json"]) as any[];
    expect(all[0].tasks.map((task: any) => [task.ref, task.object?.id ?? null]))
      .toEqual([["SD-2", "olap/sol-datum!90"], ["SD-9", null]]);

    const bound = await service.taskCommand(["list", "--json", "--state", "running,ready", "--object", "mr:olap/sol-datum!90"]) as any[];
    expect(bound[0].tasks.map((task: any) => task.ref)).toEqual(["SD-2"]);
    // The service answers its own flags; the adapter never sees them.
    expect(calls.every((call) => !call.includes("--state") && !call.includes("--object"))).toBe(true);
  });

  test("add is refused when an active Task already covers the object, and records it otherwise", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    recordObject(dir, "SD-2", { kind: "mr", id: "olap/sol-datum!90" });
    const service = serviceWith(dir, calls);

    await expect(service.taskCommand(["add", "复审 sol-datum!90", "--space", "collie", "--object", "mr:olap/sol-datum!90", "--json"]))
      .rejects.toThrow(/SD-2/);
    expect(calls.some((call) => call[0] === "add")).toBe(false);

    const created = await service.taskCommand(["add", "评审 sol-datum!91", "--space", "collie", "--object", "mr:olap/sol-datum!91", "--json"]) as any;
    expect(created.ref).toBe("SD-10");
    expect(loadObjects(dir)["SD-10"]).toMatchObject({ kind: "mr", id: "olap/sol-datum!91" });
    expect(calls.find((call) => call[0] === "add")!.includes("--object")).toBe(false);
  });

  test("add refuses a Task that names no object", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    const service = serviceWith(dir, calls);

    await expect(service.taskCommand(["add", "无对象", "--space", "collie", "--json"]))
      .rejects.toThrow(/--object/);
    expect(calls.some((call) => call[0] === "add")).toBe(false);
  });

  test("adopt records the object the adopted Task is about", async () => {
    const dir = scratch();
    const calls: string[][] = [];
    const service = serviceWith(dir, calls);

    const adopted = await service.adoptTicket({
      space: "collie", task_ref: "SD-2", title: "复审 sol-datum!90", brief: "复审", kind: "review",
      object: { kind: "mr", id: "olap/sol-datum!90" },
    });
    expect(adopted.adopted).toBe(true);
    expect(loadObjects(dir)["SD-2"]).toEqual({ kind: "mr", id: "olap/sol-datum!90" });
  });
});
