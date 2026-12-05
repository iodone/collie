import { describe, expect, test } from "bun:test";
import {
  isPushedCopy,
  knownSpaces,
  layerChain,
  resolveCoordinator,
  resolveMachine,
  resolveNotify,
  resolveRoleRunner,
  normalizeCoordinatorRunner,
  resolveTaskStore,
  setCoordinatorRunner,
  setMachineKey,
  setNotifyKey,
  setRoleRunner,
  setTaskStoreKey,
  taskStoreForProcess,
  taskStoreValues,
} from "../service/settings.ts";

describe("exact id resolution", () => {
  test("two Spaces on one folder keep independent values: no folder fallback", () => {
    const settings = {
      everywhere: { tasks: { max_running: 10 } },
      spaces: {
        alpha: { folder: "/repo", tasks: { max_running: 2 } },
        beta: { folder: "/repo", tasks: { max_running: 5 } },
      },
    };
    expect(resolveTaskStore(settings, { space: "alpha" }).max_running)
      .toEqual({ value: 2, source: "space" });
    expect(resolveTaskStore(settings, { space: "beta" }).max_running)
      .toEqual({ value: 5, source: "space" });
  });

  test("an unknown Space id takes Everywhere, never a same-folder Space's value", () => {
    const settings = {
      everywhere: { tasks: { max_running: 10 } },
      spaces: { alpha: { folder: "/repo", tasks: { max_running: 2 } } },
    };
    expect(resolveTaskStore(settings, { space: "gamma" }).max_running)
      .toEqual({ value: 10, source: "everywhere" });
    expect(resolveTaskStore(settings, {}).max_running)
      .toEqual({ value: 10, source: "everywhere" });
  });

  test("a Project is not a layer: its keys are never read", () => {
    const settings = {
      spaces: {
        alpha: { tasks: { max_running: 2 }, projects: { web: { tasks: { max_running: 7 } } } },
      },
    };
    expect(resolveTaskStore(settings, { space: "alpha" }).max_running)
      .toEqual({ value: 2, source: "space" });
    expect(resolveRoleRunner(
      { spaces: { alpha: { roles: { reviewer: { model: "sonnet" } }, projects: { web: { roles: { reviewer: { agent: "codex" } } } } } } },
      { space: "alpha" }, "reviewer",
    )).toEqual({ value: { model: "sonnet" }, source: "space" });
  });
});

describe("layer order", () => {
  const full = {
    everywhere: { tasks: { max_running: 1, base: "main", start_notes: "install" } },
    machines: { local: { tasks: { max_running: 2 } } },
    spaces: { alpha: { tasks: { max_running: 3 } } },
  };

  test("everywhere < machines[here] < spaces[spaceId]", () => {
    expect(layerChain(full, { space: "alpha" }).map((entry) => entry.name))
      .toEqual(["everywhere", "machine", "space"]);
    expect(resolveTaskStore(full, { space: "alpha" }).max_running)
      .toEqual({ value: 3, source: "space" });
    expect(resolveTaskStore(full, { space: "other" }).max_running)
      .toEqual({ value: 2, source: "machine" });
    expect(resolveTaskStore({ everywhere: full.everywhere }).max_running)
      .toEqual({ value: 1, source: "everywhere" });
  });

  test("a key only an outer layer sets keeps that layer as its source", () => {
    const resolved = resolveTaskStore(full, { space: "alpha" });
    expect(resolved.base).toEqual({ value: "main", source: "everywhere" });
    expect(resolved.start_notes).toEqual({ value: "install", source: "everywhere" });
    // Nothing sets it anywhere: the adapter's own default, marked as such.
    expect(resolved.finish_notes).toEqual({ value: "", source: "default" });
  });

  test("the task-store keys are the four a Task runs on", () => {
    expect(Object.keys(resolveTaskStore(full, { space: "alpha" })))
      .toEqual(["max_running", "base", "start_notes", "finish_notes"]);
  });

  test("a machine layer is chosen by here, and by the target's machine when named", () => {
    const settings = {
      everywhere: { tasks: { max_running: 1 } },
      machines: { local: { tasks: { max_running: 2 } }, "vm-b": { tasks: { max_running: 9 } } },
    };
    expect(resolveTaskStore(settings).max_running).toEqual({ value: 2, source: "machine" });
    expect(resolveTaskStore({ ...settings, here: "vm-b" }).max_running).toEqual({ value: 9, source: "machine" });
    expect(resolveTaskStore(settings, { machine: "vm-b" }).max_running).toEqual({ value: 9, source: "machine" });
    // A machine that is not in the file contributes nothing.
    expect(resolveTaskStore(settings, { machine: "vm-z" }).max_running).toEqual({ value: 1, source: "everywhere" });
  });

  test("clearing an override restores inheritance and drops the empty layer", () => {
    const cleared = setTaskStoreKey(full, { layer: "space", space: "alpha" }, "max_running", null);
    expect(resolveTaskStore(cleared, { space: "alpha" }).max_running)
      .toEqual({ value: 2, source: "machine" });
    expect(knownSpaces(cleared)).toEqual([]);
  });

  test("setting an override at a layer writes only that layer", () => {
    const next = setTaskStoreKey(full, { layer: "space", space: "alpha" }, "max_running", 8);
    expect(next.spaces.alpha.tasks).toEqual({ max_running: 8 });
    expect(next.everywhere.tasks).toEqual({ max_running: 1, base: "main", start_notes: "install" });
    expect(taskStoreValues(next, { space: "alpha" }).max_running).toBe(8);
  });

  test("a write takes a Project layer out of the file: it is not a layer any more", () => {
    const stale = { spaces: { alpha: { tasks: { max_running: 3 }, projects: { web: { tasks: { max_running: 4 } } } } } };
    const next = setTaskStoreKey(stale, { layer: "space", space: "alpha" }, "max_running", 5);
    expect(next.spaces.alpha).toEqual({ tasks: { max_running: 5 } });
  });

  test("a setting that is not one of the four is refused", () => {
    for (const key of ["review_rounds", "worktrees", "branch", "archive_after"]) {
      expect(() => setTaskStoreKey(full, { layer: "everywhere" }, key as never, 2))
        .toThrow(`unknown task setting: ${key}`);
    }
  });

  test("an empty string clears the override, so the field inherits again", () => {
    const set = setTaskStoreKey(full, { layer: "space", space: "alpha" }, "base", "release");
    expect(set.spaces.alpha.tasks).toEqual({ max_running: 3, base: "release" });
    const cleared = setTaskStoreKey(set, { layer: "space", space: "alpha" }, "base", "");
    expect(cleared.spaces.alpha.tasks).toEqual({ max_running: 3 });
    expect(resolveTaskStore(cleared, { space: "alpha" }).base).toEqual({ value: "main", source: "everywhere" });
  });
});

describe("a process's store", () => {
  test("resolving for another machine takes its layer, not this machine's", () => {
    const settings = {
      here: "laptop",
      everywhere: { tasks: { max_running: 1 } },
      machines: { laptop: { tasks: { max_running: 2 } }, vm: { tasks: { max_running: 9 } } },
    };
    const local = taskStoreForProcess(settings, ["alpha"]);
    expect(local.everywhere.max_running).toBe(2);
    expect(local.spaces.alpha.max_running).toBe(2);
    // One entry per Space: a process is handed no project entries.
    expect(Object.keys(local.spaces)).toEqual(["alpha"]);
    const remote = taskStoreForProcess(settings, ["alpha"], "vm");
    expect(remote.everywhere.max_running).toBe(9);
    expect(remote.spaces.alpha.max_running).toBe(9);
  });
});

describe("collaboration settings live in the Space", () => {
  test("a role runner resolves everywhere to machine to space", () => {
    const settings = {
      everywhere: { roles: { reviewer: { agent: "claude", effort: "low" } } },
      machines: { local: { roles: { reviewer: { effort: "medium" } } } },
      spaces: { alpha: { roles: { reviewer: { model: "sonnet" } } } },
    };
    expect(resolveRoleRunner(settings, { space: "alpha" }, "reviewer"))
      .toEqual({ value: { agent: "claude", effort: "medium", model: "sonnet" }, source: "space" });
    expect(resolveRoleRunner(settings, { space: "beta" }, "reviewer"))
      .toEqual({ value: { agent: "claude", effort: "medium" }, source: "machine" });
    expect(resolveRoleRunner(settings, { space: "alpha" }, "verifier"))
      .toEqual({ value: {}, source: "default" });
  });

  test("clearing a role's fields removes the role, so it inherits again", () => {
    const settings = { spaces: { alpha: { roles: { reviewer: { model: "sonnet" } } } } };
    const cleared = setRoleRunner(settings, { layer: "space", space: "alpha" }, "reviewer", { model: null });
    expect(resolveRoleRunner(cleared, { space: "alpha" }, "reviewer")).toEqual({ value: {}, source: "default" });
    expect(knownSpaces(cleared)).toEqual([]);
  });

  test("the Coordinator runner merges everywhere with spaces[space]", () => {
    const coordinator = {
      everywhere: { coordinator: { cli: "claude", effort: "high" } },
      spaces: { alpha: { coordinator: { model: "gpt-5" } } },
    };
    expect(resolveCoordinator(coordinator, "alpha"))
      .toEqual({ value: { cli: "claude", effort: "high", model: "gpt-5" }, source: "space" });
    expect(resolveCoordinator(coordinator, "beta"))
      .toEqual({ value: { cli: "claude", effort: "high" }, source: "everywhere" });
    const cleared = setCoordinatorRunner(coordinator, { layer: "space", space: "alpha" }, { model: null });
    expect(resolveCoordinator(cleared, "alpha")).toEqual({ value: { cli: "claude", effort: "high" }, source: "everywhere" });
  });

  test("a pushed copy is recognised so writes are refused there", () => {
    expect(isPushedCopy({ pushed_from: "vm-b" })).toBe(true);
    expect(isPushedCopy({ everywhere: { tasks: {} } })).toBe(false);
  });
});

describe("notification settings", () => {
  test("level and alerts resolve everywhere to machine to space", () => {
    const settings = {
      everywhere: { notify: { level: "all", alerts: true } },
      machines: { local: { notify: { alerts: false } } },
      spaces: { alpha: { notify: { level: "needs_me" } } },
    };
    expect(resolveNotify(settings, { space: "alpha" }))
      .toEqual({ level: { value: "needs_me", source: "space" }, alerts: { value: false, source: "machine" } });
    expect(resolveNotify(settings, {}))
      .toEqual({ level: { value: "all", source: "everywhere" }, alerts: { value: false, source: "machine" } });
    expect(resolveNotify({}))
      .toEqual({ level: { value: "all", source: "default" }, alerts: { value: true, source: "default" } });
  });

  test("an unknown notify key is refused, and clearing one restores inheritance", () => {
    const set = setNotifyKey({}, { layer: "space", space: "alpha" }, "level", "off");
    expect(set.spaces.alpha.notify).toEqual({ level: "off" });
    expect(resolveNotify(set, { space: "alpha" }).level).toEqual({ value: "off", source: "space" });
    const cleared = setNotifyKey(set, { layer: "space", space: "alpha" }, "level", null);
    expect(knownSpaces(cleared)).toEqual([]);
    expect(() => setNotifyKey({}, { layer: "everywhere" }, "sound" as never, true))
      .toThrow("unknown notify setting: sound");
  });
});

describe("machine rows", () => {
  test("Everywhere's machine, then the machine's own; a Space is never a layer", () => {
    const settings = {
      everywhere: { machine: { start_memory: 70, low_priority: false } },
      machines: { local: { machine: { start_memory: 60 } }, vm: { machine: { start_disk: 95 } } },
      spaces: { alpha: { machine: { start_memory: 10 } } },
    };
    expect(resolveMachine(settings)).toEqual({
      start_memory: { value: 60, source: "machine" },
      start_load: { value: 1, source: "default" },
      start_disk: { value: 90, source: "default" },
      low_priority: { value: false, source: "everywhere" },
      worker_memory: { value: 0, source: "default" },
    });
    expect(resolveMachine(settings, "vm").start_disk).toEqual({ value: 95, source: "machine" });
    // A Space's `machine` block is not a layer: it is never read.
    expect(resolveMachine({ ...settings, machines: {} }, "alpha").start_memory)
      .toEqual({ value: 70, source: "everywhere" });
  });

  test("a machine row is written Everywhere or per machine, never into a Space", () => {
    const set = setMachineKey({}, { layer: "machine", machine: "local" }, "worker_memory", 8);
    expect(set.machines.local.machine).toEqual({ worker_memory: 8 });
    expect(() => setMachineKey({}, { layer: "space", space: "alpha" }, "start_memory", 50))
      .toThrow("a machine setting is set Everywhere or per machine");
    expect(() => setMachineKey({}, { layer: "everywhere" }, "browser_idle_close" as never, 5))
      .toThrow("unknown machine setting: browser_idle_close");
  });
});

describe("the Coordinator runner's fields", () => {
  test("they are checked and shaped one way, and an empty value stays a delete", () => {
    expect(normalizeCoordinatorRunner({ cli: "codex", effort: "xhigh" })).toEqual({ cli: "codex", effort: "xhigh" });
    expect(normalizeCoordinatorRunner({ model: "  sonnet " })).toEqual({ model: "sonnet" });
    expect(normalizeCoordinatorRunner({ model: "   " })).toEqual({ model: "default" });
    expect(normalizeCoordinatorRunner({ fast: 1, perm: "full" })).toEqual({ fast: true, perm: "full" });
    // Clearing a field must stay a clear: the writer deletes a null.
    expect(normalizeCoordinatorRunner({ model: "", effort: null })).toEqual({ model: null, effort: null });
    expect(() => normalizeCoordinatorRunner({ cli: "pi" })).toThrow("CLI must be claude or codex");
    expect(() => normalizeCoordinatorRunner({ effort: "turbo" })).toThrow("invalid effort");
  });
});
