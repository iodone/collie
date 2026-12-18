import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openStateDb } from "../plugins/state/db.ts";
import { openLedger } from "../plugins/state/ledger.ts";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BUN = process.execPath;
const CLI = new URL("../bin/collie", import.meta.url).pathname;
const BACKUP = "2026-01-01T00-00-00Z";

const sandbox = () => {
  const dir = mkdtempSync(join(tmpdir(), "collie-state-restore-"));
  const state = join(dir, "state");
  const appHome = join(dir, "herdr-app");
  mkdirSync(join(appHome, "data", "backups", BACKUP), { recursive: true });
  return { dir, state, appHome, snapshot: join(appHome, "data", "backups", BACKUP, "collie-state.db") };
};

const restore = async (dir: string, state: string, appHome: string) => {
  const child = Bun.spawn([BUN, CLI, "service", "restore", "--root", dir, "--state-dir", state], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, HERDR_APP_HOME: appHome, COLLIE_API_URL: "" },
  });
  const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { out, err, code };
};

const factIds = (path: string): string[] =>
  (new Database(path).query("SELECT id FROM facts ORDER BY seq").all() as { id: string }[]).map((row) => row.id);

/** A state directory with one fact in it, and a backup holding the database as it was then. */
const seeded = () => {
  const box = sandbox();
  const db = openStateDb(box.state);
  const ledger = openLedger(db, join(box.state, "state.db"));
  ledger.append("input", { id: "in_1", source: "collie", key: "k1", title: "before the backup" });
  db.run("VACUUM INTO ?", box.snapshot);
  ledger.append("input", { id: "in_2", source: "collie", key: "k2", title: "after the backup" });
  db.close();
  return box;
};

describe("collie service restore", () => {
  test("the backup's database is the one this Collie reads again", async () => {
    const { dir, state, appHome } = seeded();
    try {
      const answer = await restore(dir, state, appHome);
      expect(answer.err).toBe("");
      expect(answer.code).toBe(0);
      expect(JSON.parse(answer.out)).toMatchObject({ restored: BACKUP, state: join(state, "state.db"), replaced: true });

      // What the backup held is what is read now; what was written after it is not.
      expect(factIds(join(state, "state.db"))).toEqual(["in_1"]);
      // What was replaced is kept beside it, with the write-ahead files that hold its last pages.
      expect(factIds(join(state, "state.db.pre-restore"))).toEqual(["in_1", "in_2"]);
      expect(existsSync(join(state, "state.db-wal"))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a running service is refused, and nothing is replaced", async () => {
    const { dir, state, appHome } = seeded();
    const server = Bun.serve({ port: 0, fetch: () => new Response("{}") });
    try {
      writeFileSync(join(state, "api.json"), JSON.stringify({ state_dir: state, host: "127.0.0.1", port: server.port }));
      const answer = await restore(dir, state, appHome);
      expect(answer.code).toBe(2);
      expect(answer.err).toContain("stop it before restoring");
      expect(factIds(join(state, "state.db"))).toEqual(["in_1", "in_2"]);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a backup that is not a database is refused, and nothing is replaced", async () => {
    const { dir, state, appHome, snapshot } = seeded();
    try {
      writeFileSync(snapshot, "this is not a database\n");
      const answer = await restore(dir, state, appHome);
      expect(answer.code).toBe(2);
      expect(answer.err).toContain("not a readable database");
      expect(factIds(join(state, "state.db"))).toEqual(["in_1", "in_2"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
