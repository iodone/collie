import { describe, expect, test } from "bun:test";
import { dumpState, openStateDb } from "../plugins/state/db.ts";
import { openLedger } from "../plugins/state/ledger.ts";
import { importDatabase } from "../plugins/state/migrate.ts";
import { readPassState, writePassState } from "../plugins/state/pass-state.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupNow, backupPass, backups, machineState, SIDEBAR_KEYS, SNAPSHOT, THIS, TERMINAL_KEYS } from "../plugins/backups/state.ts";
import type { Sh } from "../plugins/machines/reach.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

const NOW = 1_700_000_000_000;

const sandbox = () => {
  const dir = mkdtempSync(join(tmpdir(), "collie-backup-"));
  const appHome = join(dir, "herdr-app");
  mkdirSync(join(appHome, "mods"), { recursive: true });
  mkdirSync(join(appHome, "data", "backups"), { recursive: true });
  return { dir, appHome };
};

/** One machine's answer to the state script: its document, the mark, its terminals. */
const state = (doc: unknown, terminals: unknown[]): string =>
  `${JSON.stringify({ "herdr-app": { value: doc, version: 3 } })}\n--herdr-backup--\n${JSON.stringify({ terminals })}`;

describe("a backup of every machine's spaces", () => {
  test("a machine's state is its document and its own live terminals, cut to what starts one again", async () => {
    const answers: string[][] = [];
    const sh: Sh = async (argv) => {
      answers.push(argv);
      return { code: 0, out: state({ spaces: [{ id: "sp0" }] }, [
        { address: "t1", name: "hat-1", agent: "claude", template: "coordinator", cwd: "/home/me", parent: null, state: "live", status: { state: "idle" }, turn: 4 },
        { address: "vm/t3", name: "other", agent: "codex", state: "live" },
      ]), err: "" };
    };
    expect(await machineState(null, sh)).toEqual({
      doc: { spaces: [{ id: "sp0" }] }, version: 3,
      terminals: [{ address: "t1", name: "hat-1", agent: "claude", template: "coordinator", cwd: "/home/me", parent: null, state: "live" }],
    });
    expect(answers[0][0]).toBe("sh");
    expect(await machineState("vm-demo", sh)).toMatchObject({ doc: { spaces: [{ id: "sp0" }] } });
    expect(answers[1].slice(0, 4)).toEqual(["hc", "exec", "--on", "vm-demo"]);
    // No document, or a timeout: it says so instead of saving nothing at all.
    expect(await machineState(null, async () => ({ code: 1, out: "", err: "cat: no such file" }))).toEqual({ error: "cat: no such file" });
    expect(await machineState(null, async () => ({ code: 255, out: "", err: "timed out", timedOut: true }))).toEqual({ error: "timed out" });
    expect(TERMINAL_KEYS).toEqual(["address", "name", "agent", "template", "cwd", "parent", "state"]);
  });

  test("one backup holds every connected machine's state and the sidebar's own", async () => {
    const { appHome, dir } = sandbox();
    try {
      writeFileSync(join(appHome, "shared.json"), JSON.stringify({ "collie.spaceIcons": { sp0: "🏠" }, "space.colors": {}, "coordinator.slots": { sp0: "t1" }, other: 1 }));
      const run: RuntimeRunner = async (_file, args) => (args[0] === "machine"
        ? JSON.stringify({ machines: [{ name: "vm-demo", state: "connected" }, { name: "gone", state: "disconnected" }, { name: "tmp", state: "connected", temporary: true }] })
        : "{}");
      const sh: Sh = async (argv) => ({ code: 0, out: state({ spaces: [] }, [{ address: "t1", state: "live" }]), err: "" });
      const db = openStateDb(join(dir, "state"));
      const { files, durable } = await backupNow({ run, sh, appHome, db });
      expect(Object.keys(files).sort()).toEqual(["sidebar.json", `${THIS}.json`, "vm-demo.json"]);
      expect(Object.keys(durable)).toEqual(["artifacts", "facts", "task_lists", "tasks"]);
      expect(files["vm-demo.json"]).toMatchObject({ machine: "vm-demo", version: 3 });
      expect(files[`${THIS}.json`]).toMatchObject({ machine: null });
      expect(files["sidebar.json"]).toEqual(Object.fromEntries(SIDEBAR_KEYS.map((key) => [key, JSON.parse(readFileSync(join(appHome, "shared.json"), "utf8"))[key]])));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the state a round saves is the database itself, and reads back into an empty one", async () => {
    const { appHome, dir } = sandbox();
    try {
      const db = openStateDb(join(dir, "state"));
      openLedger(db, join(dir, "ledger.json")).append("message", { id: "msg_1", source: "collie", key: "rc_1" });
      writePassState(db, "news", { outbox: [] });
      const made = await backupPass({
        appHome, now: NOW, notReal: null, db,
        run: async () => JSON.stringify({ machines: [] }),
        sh: async () => ({ code: 0, out: state({ spaces: [] }, []), err: "" }),
      });

      const other = openStateDb(join(dir, "other"));
      expect(importDatabase(other, join(made!, SNAPSHOT))).toBe(2);
      // The round's own record is written after its snapshot: the one row the live database has
      // and the snapshot does not.
      const live = dumpState(db);
      live.pass_state = live.pass_state.filter((row) => row.pass !== "backups");
      expect(dumpState(other)).toEqual(live);
      expect(other.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      // A file that is not a snapshot, and one that is not there at all, are refused.
      expect(() => importDatabase(other, join(made!, "sidebar.json"))).toThrow("is not a state snapshot");
      expect(() => importDatabase(other, join(dir, "nowhere.db"))).toThrow("no state snapshot at");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a round saves when something changed, keeps the newest 48, and saves nothing when nothing did", async () => {
    const { appHome, dir } = sandbox();
    try {
      let spaces = [{ id: "sp0" }];
      const run: RuntimeRunner = async () => JSON.stringify({ machines: [] });
      const sh: Sh = async () => ({ code: 0, out: state({ spaces }, []), err: "" });
      const db = openStateDb(join(dir, "state"));
      const options = { appHome, now: NOW, run, sh, notReal: null, db };
      const report: Record<string, any> = {};
      // The first round saves, whatever the last one said.
      const first = await backupPass({ ...options, report });
      expect(first).toBe(join(appHome, "data", "backups", "2023-11-14T22-13-20Z"));
      expect(report.backups).toEqual([first]);
      expect(readdirSync(first).sort()).toEqual([SNAPSHOT, "sidebar.json", `${THIS}.json`]);
      // Ten minutes later nothing changed: nothing is saved. A pass rewriting its own state in
      // between is not a change a backup is for either.
      writePassState(db, "news", { seen: { folder: { _init: true } }, outbox: [] });
      expect(await backupPass({ ...options, now: NOW + 10 * 60_000 })).toBeNull();
      // Something changed: a new moment, and the state says which is latest.
      spaces = [{ id: "sp0" }, { id: "sp1" }];
      const second = await backupPass({ ...options, now: NOW + 20 * 60_000 });
      expect(second).not.toBe(first);
      expect(backups(appHome)).toEqual(["2023-11-14T22-13-20Z", "2023-11-14T22-33-20Z"]);
      expect(readPassState(db, "backups")).toMatchObject({ at: NOW + 20 * 60_000, saved: "2023-11-14T22-33-20Z" });
      // Only the newest 48 moments stay.
      for (let n = 2; n < 52; n++) {
        spaces = [{ id: `sp${n}` }];
        await backupPass({ ...options, now: NOW + (20 + n) * 60_000, force: true });
      }
      const kept = backups(appHome);
      expect(kept).toHaveLength(48);
      expect(kept[0]).not.toBe("2023-11-14T22-13-20Z");
      // Not where the window lives, or not the account's own environment: nothing.
      expect(await backupPass({ ...options, appHome: join(dir, "elsewhere"), force: true })).toBeNull();
      expect(await backupPass({ ...options, notReal: "HOME is /tmp, not /home/me", force: true })).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
