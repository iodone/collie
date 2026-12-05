import { describe, expect, test } from "bun:test";
import {
  isPushedCopy,
  knownSpaces,
  layerChain,
  resolveCoordinator,
  resolveRoleRunner,
  resolveTaskStore,
  setCoordinatorRunner,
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

  test("a Project is matched by id inside its own Space only", () => {
    const settings = {
      spaces: {
        alpha: { tasks: { max_running: 2 }, projects: { web: { tasks: { max_running: 7 } } } },
        beta: { tasks: { max_running: 3 } },
      },
    };
    expect(resolveTaskStore(settings, { space: "alpha", project: "web" }).max_running)
      .toEqual({ value: 7, source: "project" });
    expect(resolveTaskStore(settings, { space: "alpha", project: "api" }).max_running)
      .toEqual({ value: 2, source: "space" });
    // The same Project id in another Space is a different thing and must not be read.
    expect(resolveTaskStore(settings, { space: "beta", project: "web" }).max_running)
      .toEqual({ value: 3, source: "space" });
  });
});

describe("layer order", () => {
  const full = {
    everywhere: { tasks: { max_running: 1, base: "main", worktrees: true } },
    machines: { local: { tasks: { max_running: 2 } } },
    spaces: { alpha: { tasks: { max_running: 3 }, projects: { web: { tasks: { max_running: 4 } } } } },
  };

  test("everywhere < machines[here] < spaces[spaceId] < projects[projectId]", () => {
    expect(layerChain(full, { space: "alpha", project: "web" }).map((entry) => entry.name))
      .toEqual(["everywhere", "machine", "space", "project"]);
    expect(resolveTaskStore(full, { space: "alpha", project: "web" }).max_running)
      .toEqual({ value: 4, source: "project" });
    expect(resolveTaskStore(full, { space: "alpha" }).max_running)
      .toEqual({ value: 3, source: "space" });
    expect(resolveTaskStore(full, { space: "other" }).max_running)
      .toEqual({ value: 2, source: "machine" });
    expect(resolveTaskStore({ everywhere: full.everywhere }).max_running)
      .toEqual({ value: 1, source: "everywhere" });
  });

  test("a key only an outer layer sets keeps that layer as its source", () => {
    const resolved = resolveTaskStore(full, { space: "alpha", project: "web" });
    expect(resolved.base).toEqual({ value: "main", source: "everywhere" });
    expect(resolved.worktrees).toEqual({ value: true, source: "everywhere" });
    // Nothing sets it anywhere: the adapter's own default, marked as such.
    expect(resolved.branch).toEqual({ value: "", source: "default" });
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
    const cleared = setTaskStoreKey(full, { layer: "project", space: "alpha", project: "web" }, "max_running", null);
    expect(resolveTaskStore(cleared, { space: "alpha", project: "web" }).max_running)
      .toEqual({ value: 3, source: "space" });
    expect(knownSpaces(cleared)).toEqual([{ id: "alpha", projects: [] }]);

    const toSpace = setTaskStoreKey(cleared, { layer: "space", space: "alpha" }, "max_running", null);
    expect(resolveTaskStore(toSpace, { space: "alpha", project: "web" }).max_running)
      .toEqual({ value: 2, source: "machine" });
  });

  test("setting an override at a layer writes only that layer", () => {
    const next = setTaskStoreKey(full, { layer: "space", space: "alpha" }, "max_running", 8);
    expect(next.spaces.alpha.tasks).toEqual({ max_running: 8 });
    expect(next.spaces.alpha.projects.web.tasks).toEqual({ max_running: 4 });
    expect(next.everywhere.tasks).toEqual({ max_running: 1, base: "main", worktrees: true });
    expect(taskStoreValues(next, { space: "alpha" }).max_running).toBe(8);
  });

  test("an unknown task setting is refused", () => {
    expect(() => setTaskStoreKey(full, { layer: "everywhere" }, "review_rounds" as never, 2))
      .toThrow("unknown task setting: review_rounds");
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
    const targets = [{ id: "alpha", projects: ["web"] }];
    const local = taskStoreForProcess(settings, targets);
    expect(local.everywhere.max_running).toBe(2);
    expect(local.spaces.alpha.max_running).toBe(2);
    expect(local.spaces["alpha/web"].max_running).toBe(2);
    const remote = taskStoreForProcess(settings, targets, "vm");
    expect(remote.everywhere.max_running).toBe(9);
    expect(remote.spaces.alpha.max_running).toBe(9);
    expect(remote.spaces["alpha/web"].max_running).toBe(9);
  });
});

describe("collaboration settings live in the Space", () => {
  test("a role runner resolves everywhere to machine to space, and a Project never overrides it", () => {
    const settings = {
      everywhere: { roles: { reviewer: { agent: "claude", effort: "low" } } },
      machines: { local: { roles: { reviewer: { effort: "medium" } } } },
      spaces: {
        alpha: {
          roles: { reviewer: { model: "sonnet" } },
          projects: { web: { roles: { reviewer: { agent: "codex" } } } },
        },
      },
    };
    expect(resolveRoleRunner(settings, { space: "alpha" }, "reviewer"))
      .toEqual({ value: { agent: "claude", effort: "medium", model: "sonnet" }, source: "space" });
    expect(resolveRoleRunner(settings, { space: "alpha", project: "web" }, "reviewer"))
      .toEqual({ value: { agent: "claude", effort: "medium", model: "sonnet" }, source: "space" });
    expect(resolveRoleRunner(settings, { space: "beta" }, "reviewer"))
      .toEqual({ value: { agent: "claude", effort: "medium" }, source: "machine" });
    expect(resolveRoleRunner(settings, { space: "alpha" }, "verifier"))
      .toEqual({ value: {}, source: "default" });
  });

  test("a role runner cannot be written into a Project layer", () => {
    expect(() => setRoleRunner({}, { layer: "project", space: "alpha", project: "web" }, "reviewer", { agent: "codex" }))
      .toThrow("role runners live in the Space, not in a Project");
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
