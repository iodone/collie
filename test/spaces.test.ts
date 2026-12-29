import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { loadSpaceRegistry, spaceList, writeSpaces } from "../service/spaces.ts";

const scratch = () => mkdtempSync(join(tmpdir(), "collie-spaces-"));

describe("Space registry", () => {
  test("Collie's own workspaces.json is the one source: id, name, folder, projects, cli", () => {
    const dir = scratch();
    try {
      writeFileSync(join(dir, "workspaces.json"), JSON.stringify({
        spf57: { name: "system-weaver", folder: "/w" },
        sp273: { name: "doris", folder: "/w" },
        broken: { name: "no folder" },
      }));
      const registry = loadSpaceRegistry(dir);
      expect(registry.get("spf57")).toEqual({ id: "spf57", name: "system-weaver", folder: "/w" });
      expect(registry.get("sp273")).toEqual({ id: "sp273", name: "doris", folder: "/w" });
      expect(registry.has("broken")).toBe(false);
      expect(spaceList(registry).map((entry) => entry.id)).toEqual(["sp273", "spf57"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a missing or unreadable file is an empty registry, and an option stands in for it", () => {
    const dir = scratch();
    try {
      expect(loadSpaceRegistry(dir).size).toBe(0);
      writeFileSync(join(dir, "workspaces.json"), "{ not json");
      expect(loadSpaceRegistry(dir).size).toBe(0);
      const registry = loadSpaceRegistry(dir, { spx: { folder: "/x" } });
      expect([...registry.keys()]).toEqual(["spx"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the service refreshes its mirror from Herdr, keeping /spaces and tasks on live ids", async () => {
    const dir = scratch();
    try {
      writeFileSync(join(dir, "workspaces.json"), JSON.stringify({
        spf57: { name: "system-weaver", folder: "/w" },
        spgone: { name: "old philip-shadow", folder: "/w" },
      }));
      const list = [
        { id: "spf57", name: "system-weaver", folder: "/w" },
        { id: "spnew", name: "philip-shadow", folder: "/w/philip-shadow" },
      ];
      const service = new CollieService({
        stateDir: join(dir, "state"), configDir: dir, ruleset: { rules: [] } as never,
        spacesSource: async () => list,
      });
      expect(await service.refreshSpaces(true)).toBe(true);
      expect(service.spaceList().map((entry) => entry.id)).toEqual(["spf57", "spnew"]);
      expect(JSON.parse(readFileSync(join(dir, "workspaces.json"), "utf8"))).toEqual({
        spf57: { name: "system-weaver", folder: "/w" },
        spnew: { name: "philip-shadow", folder: "/w/philip-shadow" },
      });
      expect(await service.refreshSpaces(true)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("task add refuses a Space the registry does not know", async () => {
    const dir = scratch();
    try {
      const service = new CollieService({
        stateDir: join(dir, "state"), configDir: dir, ruleset: { rules: [] } as never,
        workspaces: { spgood: { folder: dir } }, taskStore: { dir: join(dir, "tasks") },
      });
      // A stale Space id from an old mirror used to attach a Task with no Inbox to show it in.
      await expect(service.taskCommand(["add", "Doc", "--folder", dir, "--space", "spgone"]))
        .rejects.toThrow("unknown space spgone; Collie knows: spgood");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a refresh writes Herdr's Spaces whole: a Space that is gone is dropped", () => {
    const dir = scratch();
    try {
      writeFileSync(join(dir, "workspaces.json"), JSON.stringify({
        spf57: { name: "system-weaver", folder: "/w" },
        spgone: { name: "deleted", folder: "/w" },
      }));
      const list = [
        { id: "spf57", name: "system-weaver", folder: "/w" },
        { id: "sp273", name: "doris", folder: "/w" },
      ];
      expect(writeSpaces(dir, list)).toBe(true);
      const registry = loadSpaceRegistry(dir);
      expect([...registry.keys()].sort()).toEqual(["sp273", "spf57"]);
      expect(registry.get("sp273")).toEqual({ id: "sp273", name: "doris", folder: "/w" });
      // Nothing changed, so nothing is written.
      expect(writeSpaces(dir, list)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
