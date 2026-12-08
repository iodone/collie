// machines sync: the same Collie on every machine herdr-core links to. The program that installs
// there is compared with the vendored one (the vendor's own INSTALL, on the same payload and the
// same starting state); the rest runs against sandbox machines.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { VENDOR, REPO, vendorPresent } from "./vendor.ts";
import { CollieService } from "../service/main.ts";
import { syncDue, syncText, verdict, version } from "../kernel/machines.ts";
import { SYNC_DEBOUNCE_MS, SYNC_RETRY_MS, syncRound } from "../plugins/machines/pass.ts";
import { manifest, readJson, STAMP, sync, versionHere, type Remote } from "../plugins/machines/sync.ts";
import { storeRoot, type Json } from "../plugins/task/store.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

const NOW = 1_700_000_000_000;
const PROGRAM = readFileSync(join(REPO, "plugins", "machines", "remote-install.ts"), "utf8");
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const b64 = (text: string): string => Buffer.from(text).toString("base64");

const write = (home: string, rel: string, text: string, mode = 0o644): void => {
  mkdirSync(dirname(join(home, rel)), { recursive: true });
  writeFileSync(join(home, rel), text, { mode });
};
const scratch = (): string => mkdtempSync(join(tmpdir(), "collie-machines-"));

// Nothing in this file reads or writes the account's own home: it is a sandbox for the whole file.
const homeBefore = process.env.HOME;
beforeAll(() => { process.env.HOME = join(scratch(), "home"); });
afterAll(() => { if (homeBefore === undefined) delete process.env.HOME; else process.env.HOME = homeBefore; });

/** This machine: what an install put here (its manifest), plus a file it does not have. */
function here(base: string): string {
  const home = join(base, "here");
  write(home, ".local/bin/collie", "#!/usr/bin/env bun\n// collie\n", 0o755);
  write(home, ".local/bin/collie-sync", "#!/usr/bin/env bun\n// collie-sync\n", 0o755);
  write(home, ".config/collie/roles/worker.md", "the worker role\n");
  write(home, ".config/herdr-app/installed.collie.json", JSON.stringify({
    schema: 1, name: "collie", version: "0.0.0",
    files: {
      ".local/bin/collie": "x", ".local/bin/collie-sync": "x", ".config/collie/roles/worker.md": "x",
      ".local/bin/collie-secret": "x",
    },
    modes: { ".local/bin/collie": 0o755, ".local/bin/collie-sync": 0o755, ".config/collie/roles/worker.md": 0o644 },
  }));
  // Installed here by a sync: its source's time is the stamp's, not when it landed here.
  write(home, STAMP, JSON.stringify({ version: "old", from: "laptop", at: 5, files: { ".local/bin/collie": { sha: sha("#!/usr/bin/env bun\n// collie\n"), at: 1234 } } }));
  return home;
}

/** The other machine, as the install program sees it: its home is the sandbox's. */
const localRemote = (home: string, seen: Json[] = []): Remote => async (_machine, payload) => {
  seen.push(payload);
  const result = Bun.spawnSync(["bun", "-e", PROGRAM], { stdin: Buffer.from(JSON.stringify(payload)), env: { ...process.env, HOME: home } });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `failed (${result.exitCode})`);
  return JSON.parse(result.stdout.toString().trim().split("\n").at(-1) ?? "");
};

const hc = (machines: Json[]): RuntimeRunner => async (_file, args) => {
  if (args[0] === "machine" && args[1] === "ls") return JSON.stringify({ machines });
  if (args[0] === "server" && args[1] === "status") return JSON.stringify({ core: { name: "laptop" } });
  return "{}";
};

describe("what a machine would install (manifest)", () => {
  test("every file the install manifest and the sync stamp name, as it is here", () => {
    const home = here(scratch());
    const m = manifest({ home });
    expect(m.version).toMatch(/^[0-9a-f]{12}$/);
    expect(m.files.map((file) => file.path)).toEqual([
      ".config/collie/roles/worker.md", ".local/bin/collie", ".local/bin/collie-sync",
    ]); // sorted, and the file this machine does not have is not sent
    const [role, collie, syncFile] = m.files;
    expect(role.protect).toBe(true);
    expect(role.test).toBeUndefined();
    expect(role.mode).toBe(0o644);
    expect(collie.protect).toBe(false);
    expect(collie.test).toEqual(["--help"]);
    expect(collie.mode).toBe(0o755);
    expect(collie.at).toBe(1234); // the stamp's time: a sync put it here
    expect(syncFile.at).toBe(Math.trunc(statSync(join(home, ".local/bin/collie-sync")).mtimeMs));
    expect(collie.data.toString()).toBe("#!/usr/bin/env bun\n// collie\n");
  });

  test("the version is the same for the same files, and another for other bytes", () => {
    const home = here(scratch());
    const before = manifest({ home }).version;
    expect(manifest({ home }).version).toBe(before);
    // What a round asks for is the same version, and it notices a file that changed.
    expect(versionHere(home)).toBe(before);
    expect(versionHere(home)).toBe(before);
    write(home, ".config/collie/roles/worker.md", "another role\n");
    expect(manifest({ home }).version).not.toBe(before);
    expect(versionHere(home)).toBe(manifest({ home }).version);
    expect(version([{ path: "a", sha: "x", mode: 0o755 }])).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("sync, over a link", () => {
  test("installs what is missing or behind, records it, and skips a machine that is current", async () => {
    const base = scratch();
    const home = here(base);
    const other = join(base, "vm");
    mkdirSync(other, { recursive: true });
    const root = storeRoot(join(base, "tasks"));
    const seen: Json[] = [];
    const first = await sync({ root, home, now: NOW, run: hc([{ name: "vm", state: "connected" }]), remote: localRemote(other, seen) });
    const m = manifest({ home });
    expect(first.version).toBe(m.version);
    expect(first.machines).toHaveLength(1);
    const [row] = first.machines;
    expect(row.state).toBe("current");
    expect(row.details).toEqual([]);
    expect(row.changed).toEqual([".config/collie/roles/worker.md", ".local/bin/collie", ".local/bin/collie-sync"]);
    expect(row.installed).toBe(m.version);
    // The check asks with no bytes; the install sends bytes only for what is missing or behind.
    expect(seen[0].op).toBe("check");
    expect(seen[0].files.every((file: Json) => file.data === undefined)).toBe(true);
    expect(seen[1].op).toBe("install");
    expect(seen[1].files.filter((file: Json) => file.data !== undefined).map((file: Json) => file.path)).toEqual(row.changed);
    // There: the bytes, the modes, and the stamp that says a sync installed them.
    expect(readFileSync(join(other, ".local/bin/collie"), "utf8")).toBe("#!/usr/bin/env bun\n// collie\n");
    expect(statSync(join(other, ".local/bin/collie")).mode & 0o777).toBe(0o755);
    expect(JSON.parse(readFileSync(join(other, STAMP), "utf8"))).toMatchObject({ version: m.version, from: "laptop" });
    expect(JSON.parse(readFileSync(join(root.dir, ".machines.json"), "utf8"))).toEqual({
      machines: { vm: { state: "current", checked: NOW, details: [], synced: m.version } },
    });

    const second = await sync({ root, home, now: NOW + 1, run: hc([{ name: "vm", state: "connected" }]), remote: localRemote(other, seen) });
    expect(second.machines[0].state).toBe("current");
    expect(second.machines[0].changed).toEqual([]);
    expect(seen).toHaveLength(3); // a current machine is checked and left alone
  });

  test("a check reports what is out of date and why; a template someone changed there is kept unless forced", async () => {
    const base = scratch();
    const home = here(base);
    const other = join(base, "vm");
    mkdirSync(other, { recursive: true });
    const root = storeRoot(join(base, "tasks"));
    const run = hc([{ name: "vm", state: "connected" }]);
    await sync({ root, home, now: NOW, run, remote: localRemote(other) });
    write(other, ".local/bin/collie-sync", "someone's own version\n");
    write(other, ".config/collie/roles/worker.md", "edited there\n");

    const check = await sync({ root, home, now: NOW + 1, run, remote: localRemote(other), op: "check" });
    expect(check.machines[0].state).toBe("drift");
    expect(check.machines[0].details).toEqual(["worker.md: changed there", "collie-sync: behind"]);
    expect(readFileSync(join(other, ".config/collie/roles/worker.md"), "utf8")).toBe("edited there\n");
    // Not current any more: the recorded version is dropped.
    expect(JSON.parse(readFileSync(join(root.dir, ".machines.json"), "utf8")).machines.vm.synced).toBeUndefined();

    const plain = await sync({ root, home, now: NOW + 2, run, remote: localRemote(other) });
    expect(plain.machines[0].state).toBe("drift");
    expect(plain.machines[0].details).toEqual(["worker.md: changed there"]);
    expect(plain.machines[0].changed).toEqual([".local/bin/collie-sync"]);

    const forced = await sync({ root, home, now: NOW + 3, run, remote: localRemote(other), force: true });
    expect(forced.machines[0].state).toBe("current");
    expect(forced.machines[0].changed).toEqual([".config/collie/roles/worker.md"]); // the rest is current now
    expect(readFileSync(join(other, ".config/collie/roles/worker.md"), "utf8")).toBe("the worker role\n");
    expect(readFileSync(join(other, ".local/bin/collie-sync.bak"), "utf8")).toBe("someone's own version\n");
  });

  test("a machine that answers nothing is not a machine that is current", async () => {
    const base = scratch();
    const home = here(base);
    const root = storeRoot(join(base, "tasks"));
    const run = hc([{ name: "vm", state: "connected" }]);
    const rows = (await sync({ root, home, now: NOW, run, remote: async () => ({}) })).machines;
    expect(rows[0].state).toBe("unreachable");
    expect(rows[0].details[0]).toStartWith("unreadable answer:");
    // And nothing installed here is nothing to put there.
    await expect(sync({ root, home: join(base, "empty"), now: NOW, run, remote: localRemote(join(base, "x")) }))
      .rejects.toThrow("nothing to sync: this machine has no Collie install manifest");
  });

  test("only the machines named, and what a link or a machine that cannot be reached says", async () => {
    const base = scratch();
    const home = here(base);
    const root = storeRoot(join(base, "tasks"));
    const run = hc([
      { name: "vm", state: "connected" },
      { name: "spare", state: "down" },
      { name: "temp", state: "connected", temporary: true },
    ]);
    const rows = (await sync({ root, home, now: NOW, run, remote: async () => { throw new Error("timed out"); }, names: ["vm", "spare"] })).machines;
    expect(rows.map((row) => row.machine)).toEqual(["vm", "spare"]);
    expect(rows[0]).toMatchObject({ state: "unreachable", details: ["timed out"] });
    expect(rows[1]).toMatchObject({ state: "unreachable", details: ["herdr-core link down"] });
    // The temporary link is not a machine to keep in step.
    expect((await sync({ root, home, now: NOW, run, remote: localRemote(join(base, "x")) })).machines.map((row) => row.machine)).toEqual(["vm", "spare"]);
    await expect(sync({ root, home, now: NOW, run, remote: localRemote(join(base, "x")), names: ["ghost"] }))
      .rejects.toThrow("no machine named ghost here (hc machine ls)");
  });
});

describe("the round's decision: which machines need the tools", () => {
  const round = (over: Json = {}): Json => ({
    machines: [{ name: "vm", state: "connected" }], version: "v2", now: NOW,
    debounce: SYNC_DEBOUNCE_MS, retry: SYNC_RETRY_MS, ...over,
  });

  test("not until the tools here have stayed put", () => {
    const first = syncDue({}, round());
    expect(first.due).toEqual([]);
    expect(first.state).toMatchObject({ seen: "v2", seen_at: NOW });
    expect(first.state.machines.vm).toEqual({ link: "connected" });
    const second = syncDue(first.state, round({ now: NOW + SYNC_DEBOUNCE_MS }));
    expect(second.due).toEqual(["vm"]);
    expect(second.state.machines.vm).toMatchObject({ synced_try: "v2", at: NOW + SYNC_DEBOUNCE_MS });
  });

  test("a machine that is current is left alone; one that just connected, or whose try is old, is not", () => {
    const stable = { seen: "v2", seen_at: NOW - 60_000 };
    const current = { ...stable, machines: { vm: { link: "connected", synced: "v2" } } };
    expect(syncDue(current, round()).due).toEqual([]);
    const tried = { ...stable, machines: { vm: { link: "connected", synced_try: "v2", at: NOW - 1_000 } } };
    expect(syncDue(tried, round()).due).toEqual([]); // tried a moment ago
    expect(syncDue(tried, round({ now: NOW + SYNC_RETRY_MS })).due).toEqual(["vm"]);
    const back = { ...stable, machines: { vm: { link: "down", synced_try: "v2", at: NOW - 1_000 } } };
    expect(syncDue(back, round()).due).toEqual(["vm"]); // it just connected
    expect(syncDue(current, round({ machines: [{ name: "vm", state: "down" }] })).due).toEqual([]);
  });

  test("the round starts that sync in the background and names it in its report", async () => {
    const base = scratch();
    const home = here(base);
    const other = join(base, "vm");
    mkdirSync(other, { recursive: true });
    const root = storeRoot(join(base, "tasks"));
    const run = hc([{ name: "vm", state: "connected" }]);
    const report: Json = {};
    const seen: Json[] = [];
    // The tools here have not stayed put yet: nothing starts.
    expect(await syncRound({ root, home, now: NOW, run, report, remote: localRemote(other, seen) })).toEqual([]);
    expect(report.synced).toBeUndefined();
    expect(seen).toEqual([]);
    // A round later they have.
    expect(await syncRound({ root, home, now: NOW + SYNC_DEBOUNCE_MS, run, report, remote: localRemote(other, seen) })).toEqual(["vm"]);
    expect(report.synced).toEqual(["vm"]);
    const until = async (done: () => boolean): Promise<void> => {
      for (let i = 0; i < 300 && !done(); i += 1) await Bun.sleep(10);
      expect(done()).toBe(true);
    };
    await until(() => existsSync(join(other, ".local/bin/collie")));
    await until(() => readJson(join(root.dir, ".machines.json"))?.machines?.vm?.synced === manifest({ home }).version);
    // And the next round finds it current.
    expect(await syncRound({ root, home, now: NOW + 2 * SYNC_DEBOUNCE_MS, run, report: {}, remote: localRemote(other, seen) })).toEqual([]);
  });
});

describe("the install program on the other machine", () => {
  const payload = (files: Json[], op: "check" | "install" = "install", force = false): Json => ({
    op, version: "v1", from: "laptop", stamp: STAMP, force, files,
  });
  const run = (home: string, body: Json): Json => {
    const result = Bun.spawnSync(["bun", "-e", PROGRAM], { stdin: Buffer.from(JSON.stringify(body)), env: { ...process.env, HOME: home } });
    expect(result.stderr.toString()).toBe("");
    return JSON.parse(result.stdout.toString());
  };

  test("an entry that must run is tried before it is swapped in; one that fails is not", () => {
    const home = scratch();
    write(home, ".local/bin/collie", "the old entry\n");
    const entry = readFileSync(join(REPO, "bin", "collie"));
    const answer = run(home, payload([
      { path: ".local/bin/collie", sha: sha(entry.toString()), mode: 0o755, at: 1, data: entry.toString("base64"), test: ["--help"] },
    ]));
    expect(answer.files[".local/bin/collie"]).toBe("installed");
    expect(readFileSync(join(home, ".local/bin/collie"), "utf8")).toBe(entry.toString());
    expect(readFileSync(join(home, ".local/bin/collie.bak"), "utf8")).toBe("the old entry\n");

    const broken = "#!/usr/bin/env bun\nprocess.exit(3)\n";
    const failed = run(home, { ...payload([
      { path: ".local/bin/collie-sync", sha: sha(broken), mode: 0o755, at: 1, data: b64(broken), test: ["--help"] },
    ]), version: "v2" });
    expect(failed.files[".local/bin/collie-sync"]).toStartWith("failed: its test failed:");
    expect(existsSync(join(home, ".local/bin/collie-sync"))).toBe(false);
    expect(existsSync(join(home, ".local/bin/collie-sync.bak"))).toBe(false);
    // Not everything is in place, so the stamp does not claim this machine is at v2.
    expect(failed.stamp.version).toBe("v1");
    expect(JSON.parse(readFileSync(join(home, STAMP), "utf8")).files[".local/bin/collie-sync"]).toBeUndefined();
  });

  test("bytes that are not the manifest's are never swapped in", () => {
    const home = scratch();
    const answer = run(home, payload([{ path: ".local/bin/collie", sha: sha("what the manifest names"), mode: 0o755, at: 1, data: b64("something else") }]));
    expect(answer.files[".local/bin/collie"]).toStartWith("failed: its bytes are not the ones the manifest names");
    expect(existsSync(join(home, ".local/bin/collie"))).toBe(false);
  });

  test("a link there is that machine's own copy, and a check changes nothing", () => {
    const home = scratch();
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    symlinkSync("/elsewhere", join(home, ".local/bin/collie"));
    const files = [{ path: ".local/bin/collie", sha: sha("collie"), mode: 0o755, at: 1, data: b64("collie") }];
    expect(run(home, payload(files, "check")).files[".local/bin/collie"]).toBe("own copy");
    expect(existsSync(join(home, STAMP))).toBe(false);
    expect(run(home, payload(files)).files[".local/bin/collie"]).toBe("own copy");
    expect(readlinkSync(join(home, ".local/bin/collie"))).toBe("/elsewhere");
  });
});

describe("the vendored install program, on the same payload and the same machine", () => {
  const vendorProgram = vendorPresent
    ? spawnSync("python3", ["-c", "import sys; sys.path.insert(0, sys.argv[1]); from herdr_task.machines import INSTALL; sys.stdout.write(INSTALL)", VENDOR], { encoding: "utf8" }).stdout
    : "";

  /** The same machine twice: its files as the payload's manifest has them, an older copy, a newer
   *  one, a template someone edited, a link and a file that is not there at all. */
  const seed = (home: string): void => {
    write(home, ".local/bin/collie", "current bytes", 0o755);
    write(home, ".local/bin/collie-sync", "old bytes", 0o755);
    write(home, ".local/bin/collie-secret", "newer bytes", 0o755);
    write(home, ".config/collie/roles/worker.md", "edited here");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    symlinkSync("/elsewhere", join(home, ".local/bin/collie-inbox"));
    write(home, STAMP, JSON.stringify({
      version: "old", from: "laptop", at: 5,
      files: { ".local/bin/collie-secret": { sha: sha("newer bytes"), at: 9_000 } },
    }));
  };
  const files = (withData: boolean): Json[] => [
    { path: ".local/bin/collie", sha: sha("current bytes"), mode: 0o755, at: 1_000, ...(withData ? { data: b64("current bytes") } : {}) },
    { path: ".local/bin/collie-sync", sha: sha("new bytes"), mode: 0o755, at: 2_000, ...(withData ? { data: b64("new bytes") } : {}) },
    { path: ".local/bin/collie-secret", sha: sha("older bytes"), mode: 0o755, at: 1_000, ...(withData ? { data: b64("older bytes") } : {}) },
    { path: ".config/collie/roles/worker.md", sha: sha("the template"), mode: 0o644, at: 3_000, protect: true, ...(withData ? { data: b64("the template") } : {}) },
    { path: ".local/bin/collie-inbox", sha: sha("inbox"), mode: 0o755, at: 4_000, ...(withData ? { data: b64("inbox") } : {}) },
    { path: ".local/bin/collie-receipts", sha: sha("receipts"), mode: 0o755, at: 5_000, ...(withData ? { data: b64("receipts") } : {}) },
  ];
  const body = (op: "check" | "install", force = false): Json => ({
    op, version: "v1", from: "laptop", stamp: STAMP, force, files: files(op === "install"), links: [], touch: [],
  });
  const theirs = (home: string, payload: Json): Json => JSON.parse(spawnSync("python3", ["-c", vendorProgram], {
    input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, HOME: home },
  }).stdout);
  const mine = (home: string, payload: Json): Json => JSON.parse(spawnSync("bun", ["-e", PROGRAM], {
    input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, HOME: home },
  }).stdout);
  /** What both must agree on: every file's state, what the stamp then says, and the machine. */
  const compare = (op: "check" | "install", force = false): void => {
    const a = scratch();
    const b = scratch();
    seed(a);
    seed(b);
    const want = theirs(a, body(op, force));
    const got = mine(b, body(op, force));
    expect(got.files).toEqual(want.files);
    expect(got.stamp.version).toEqual(want.stamp.version);
    expect(got.stamp.from).toEqual(want.stamp.from);
    expect(got.os).toEqual(want.os);
    expect(JSON.parse(readFileSync(join(b, STAMP), "utf8")).files).toEqual(JSON.parse(readFileSync(join(a, STAMP), "utf8")).files);
    const bytes = (home: string, rel: string): string | null => (existsSync(join(home, rel)) ? readFileSync(join(home, rel), "utf8") : null);
    for (const rel of [".local/bin/collie", ".local/bin/collie-sync", ".local/bin/collie-secret", ".config/collie/roles/worker.md", ".local/bin/collie-receipts"]) {
      expect(bytes(b, rel)).toBe(bytes(a, rel));
    }
  };

  test.skipIf(!vendorPresent)("a check: current, behind, newer there, changed there, own copy, missing", () => {
    const home = scratch();
    seed(home);
    expect(Object.fromEntries(Object.entries(mine(home, body("check")).files))).toEqual({
      ".local/bin/collie": "current", ".local/bin/collie-sync": "behind", ".local/bin/collie-secret": "newer there",
      ".config/collie/roles/worker.md": "changed there", ".local/bin/collie-inbox": "own copy", ".local/bin/collie-receipts": "missing",
    });
    compare("check");
  });

  test.skipIf(!vendorPresent)("an install: only what is missing or behind, and what --force replaces", () => {
    compare("install");
    compare("install", true);
  });
});

describe("what the service answers for `collie machines sync`", () => {
  test("no other machine connected here", async () => {
    const base = scratch();
    const ruleset = await Bun.file(join(REPO, "protocol", "fixtures", "ruleset.json")).json();
    const service = new CollieService({
      stateDir: join(base, "state"), ruleset, configDir: join(base, "config"), workspaces: {},
      runtime: { run: hc([]) },
    });
    // Nothing to sync: the round answers with its words, and no machine is asked anything.
    const answer = await service.machinesCommand(["sync"]);
    expect(answer.text).toBe("No other machines connected here.");
    expect(answer.machines).toEqual([]);
    expect(answer.code).toBeUndefined();
    await expect(service.machinesCommand(["reach"])).rejects.toThrow("machines supports only sync");
  });
});

describe("the kernel's words", () => {
  test("a verdict names each file that is not in place, in order", () => {
    expect(verdict({ files: { "a/collie": "current", "b/collie-sync": "installed" } })).toEqual({ state: "current", details: [] });
    expect(verdict({ files: { "b/collie-sync": "behind", "a/collie": "changed there" } })).toEqual({ state: "drift", details: ["collie: changed there", "collie-sync: behind"] });
    expect(verdict({ files: { "a/collie": "failed: its test failed" } }).state).toBe("failed");
  });

  test("what a person reads", () => {
    expect(syncText([], "abc")).toBe("No other machines connected here.");
    expect(syncText([
      { machine: "vm", state: "current", changed: [".local/bin/collie"] },
      { machine: "spare", state: "drift", details: ["collie-sync: behind"] },
      { machine: "gone", state: "unreachable", details: ["herdr-core link down"] },
    ], "abc")).toBe([
      "Tools here: version abc.",
      "  vm: current (updated 1 file(s))",
      "  spare: out of date",
      "      collie-sync: behind",
      "  gone: can't reach",
      "      herdr-core link down",
    ].join("\n"));
  });
});
