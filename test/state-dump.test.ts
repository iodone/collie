import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dumpState, openStateDb } from "../plugins/state/db.ts";
import { importState } from "../plugins/state/migrate.ts";
import { CollieService } from "../service/main.ts";

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const paths: string[] = [];

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "collie-dump-"));
  paths.push(dir);
  return dir;
}

/** What `collie state dump` prints: every table, keys in order, indented. */
function dumpText(db: ReturnType<typeof openStateDb>): string {
  const sort = (part: any): any => {
    if (Array.isArray(part)) return part.map(sort);
    if (part && typeof part === "object") return Object.fromEntries(Object.keys(part).sort().map((key) => [key, sort(part[key])]));
    return part;
  };
  return JSON.stringify(sort(dumpState(db)), null, 2);
}

function fakeAgent() {
  return {
    run: async (args: string[]) => {
      if (args[0] === "add") return { ref: "HAT-42", title: args[1], space: "collie", state: "todo", folder: args[args.indexOf("--folder") + 1] };
      if (args[0] === "start") return { ref: "HAT-42", state: "running" };
      if (args[0] === "list") return [];
      return {
        id: 42, key: "HAT-42", ref: "HAT-42", state: "ready", started_at: 1_763_664_030_000, ready_at: Date.now(),
        evidence: { summary: "ticket 完成", details: "- 已复核", commits: { list: [["abc1234", "ticket"]] }, proof: { id: "proof-1", title: "tests passed" } },
      };
    },
  };
}

describe("collie state dump", () => {
  test("a dump of a database reimported from that dump is the same text", async () => {
    const dir = scratch();
    const target = scratch();
    try {
      const service = new CollieService({
        stateDir: dir, ruleset, workspaces: { collie: { folder: "/repo/collie" } }, agent: fakeAgent(),
      });
      await service.createTicket({ space: "collie", title: "dump me", brief: "# dump me\n\n正文在事实里。", kind: "review" });

      const source = openStateDb(dir);
      const dump = dumpText(source);
      source.close();
      // The text a person greps: one table per key, one row per line, nothing that depends on when
      // it was printed.
      expect(dump.startsWith('{\n  "')).toBe(true);
      for (const table of ["artifacts", "facts", "lanes", "pass_state", "task_lists", "tasks"]) expect(dump).toContain(`"${table}": [`);
      expect(dump).toContain('"kind": "decision"');

      const restored = openStateDb(target);
      importState(restored, JSON.parse(dump));
      expect(dumpText(restored)).toBe(dump);
      expect((restored.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
      restored.close();
    } finally {
      while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true });
    }
  });
});
