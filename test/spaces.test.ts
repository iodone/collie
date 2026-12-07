import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSpaceRegistry, spaceList, spacesForProject } from "../service/spaces.ts";

const scratch = () => mkdtempSync(join(tmpdir(), "collie-spaces-"));

describe("Space registry", () => {
  test("Herdr's list is the base and workspaces.json overlays project folders", () => {
    const dir = scratch();
    try {
      writeFileSync(join(dir, "spaces.json"), JSON.stringify({
        spf57: { name: "system-weaver", folder: "/w" },
        sp273: { name: "doris", folder: "/w" },
      }));
      writeFileSync(join(dir, "workspaces.json"), JSON.stringify({
        sp273: { folder: "/w", projects: { "doris-cli": "/w/projects/doris-cli" } },
      }));
      const registry = loadSpaceRegistry(dir);
      expect(registry.get("sp273")).toEqual({
        id: "sp273", name: "doris", folder: "/w", projects: { "doris-cli": "/w/projects/doris-cli" },
      });
      expect(spaceList(registry).map((entry) => entry.id)).toEqual(["sp273", "spf57"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("two Spaces may share one folder, and a project resolves to the Space that claims it", () => {
    const dir = scratch();
    try {
      writeFileSync(join(dir, "spaces.json"), JSON.stringify({
        spf57: { name: "system-weaver", folder: "/w" },
        sp273: { name: "doris", folder: "/w" },
      }));
      writeFileSync(join(dir, "workspaces.json"), JSON.stringify({
        sp273: { folder: "/w", projects: { "doris-cli": "/w/projects/doris-cli" } },
        spf57: { folder: "/w", projects: { miergo: "/w/projects/miergo" } },
      }));
      const registry = loadSpaceRegistry(dir);
      expect(spacesForProject(registry, "doris-cli")).toEqual(["sp273"]);
      expect(spacesForProject(registry, "miergo")).toEqual(["spf57"]);
      // A project no Space claims belongs to nobody: the caller has to say which Space it is for.
      expect(spacesForProject(registry, "kyuubi")).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an explicit option wins over the files", () => {
    const dir = scratch();
    try {
      writeFileSync(join(dir, "workspaces.json"), JSON.stringify({ spf57: { folder: "/w" } }));
      const registry = loadSpaceRegistry(dir, { spx: { folder: "/x" } });
      expect([...registry.keys()].sort()).toEqual(["spf57", "spx"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
