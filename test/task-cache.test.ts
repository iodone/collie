// The service's Task cache against the store: what a full list is allowed to remove, and what it
// is not. Getting this wrong hides live work, so both directions are pinned.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const paths: string[] = [];
const savedStore = process.env.COLLIE_TASK_STORE;
afterEach(() => {
  while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true });
  if (savedStore === undefined) delete process.env.COLLIE_TASK_STORE;
  else process.env.COLLIE_TASK_STORE = savedStore;
});

/** A service whose `list --all` answers with `groups`, and a task-store directory that declares `folders`. */
function serviceListing(groups: unknown[] | (() => unknown[]), folders: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "collie-task-cache-"));
  paths.push(dir);
  const store = join(dir, "tasks");
  mkdirSync(store, { recursive: true });
  process.env.COLLIE_TASK_STORE = store;
  for (const [index, folder] of folders.entries()) {
    writeFileSync(join(store, `store-${index}.json`), JSON.stringify({ folder, tasks: [] }));
  }
  const service = new CollieService({
    stateDir: dir, configDir: dir, ruleset,
    agent: { run: async (args: string[]) => (args[0] === "list" ? (typeof groups === "function" ? groups() : groups) : []) },
  });
  return { dir, store, service };
}

const refs = async (service: CollieService) => (await service.inboxSnapshot()).tasks.map((task: { ref: string }) => task.ref);

describe("the Task cache", () => {
  test("a list that reports nothing removes nothing", async () => {
    let listed: unknown[] = [{ folder: "/repo/a", tasks: [{ ref: "A-1", state: "running" }] }];
    const { service } = serviceListing(() => listed, ["/repo/a"]);
    expect(await refs(service)).toEqual(["A-1"]);
    // A failed or empty list is not evidence: the Task this process just spawned must stay actionable.
    listed = [];
    expect(await refs(service)).toEqual(["A-1"]);
  });

  test("a store that reports its folder without the Task removes it", async () => {
    let listed: unknown[] = [{ folder: "/repo/a", tasks: [{ ref: "A-1", state: "running" }] }];
    const { service } = serviceListing(() => listed, ["/repo/a"]);
    expect(await refs(service)).toEqual(["A-1"]);
    listed = [{ folder: "/repo/a", tasks: [] }];
    expect(await refs(service)).toEqual([]);
  });

  test("a folder no store file declares any more loses its Tasks", async () => {
    let listed: unknown[] = [
      { folder: "/repo/a", tasks: [{ ref: "A-1", state: "running" }] },
      { folder: "/repo/b", tasks: [{ ref: "B-1", state: "running" }] },
    ];
    const { service, store } = serviceListing(() => listed, ["/repo/a", "/repo/b"]);
    expect((await refs(service)).sort()).toEqual(["A-1", "B-1"]);
    // /repo/b's list is gone from the store and the list no longer reports it: its Task is gone too.
    service.db.run("DELETE FROM task_lists WHERE folder = ?", "/repo/b");
    listed = [{ folder: "/repo/a", tasks: [{ ref: "A-1", state: "running" }] }];
    expect(await refs(service)).toEqual(["A-1"]);
  });

  test("a folder whose store still exists but was not reported keeps its Tasks", async () => {
    let listed: unknown[] = [{ folder: "/repo/a", tasks: [{ ref: "A-1", state: "running" }] }];
    const { service } = serviceListing(() => listed, ["/repo/a", "/repo/b"]);
    expect(await refs(service)).toEqual(["A-1"]);
    // /repo/b's store could not be read: the list says nothing about it, so its Tasks stay.
    listed = [{ folder: "/repo/a", tasks: [{ ref: "A-1", state: "running" }] }];
    await service.inboxSnapshot();
    listed = [{ folder: "/repo/a", tasks: [{ ref: "A-1", state: "running" }] }, { folder: "/repo/b", tasks: [{ ref: "B-1", state: "running" }] }];
    expect((await refs(service)).sort()).toEqual(["A-1", "B-1"]);
  });
});
