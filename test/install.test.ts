// The installer, end to end: a source checkout, a temporary HOME, a fake bun/git on PATH, and no
// interpreter anywhere on it.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const BUN = process.execPath;
const BUN_DIR = dirname(BUN);
let base = "";
let home = "";
let root = "";
let source = "";
let fakeBin = "";

const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const isFile = (path: string): boolean => { try { return statSync(path).isFile(); } catch { return false; } };
const isDir = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };
const executable = (path: string): boolean => { try { return (statSync(path).mode & 0o100) !== 0; } catch { return false; } };
const readJson = (path: string): any => JSON.parse(readFileSync(path, "utf8"));

function layoutMods(value: any): Set<string> {
  const found = new Set<string>();
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (key === "mod" && typeof child === "string") found.add(child);
      else for (const mod of layoutMods(child)) found.add(mod);
    }
  } else if (Array.isArray(value)) {
    for (const child of value) for (const mod of layoutMods(child)) found.add(mod);
  }
  return found;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "collie-test-"));
  home = join(base, "home");
  root = join(base, "root");
  source = join(base, "source");
  fakeBin = join(base, "fake-bin");
  // the source checkout
  mkdirSync(source, { recursive: true });
  for (const directory of ["bin", "layouts", "templates", "defaults", "lib", "core", "design", "mods", "kernel", "plugins", "service", "protocol", "skills"]) {
    if (existsSync(join(REPO, directory))) cpSync(join(REPO, directory), join(source, directory), { recursive: true });
  }
  cpSync(join(REPO, "addons.json"), join(source, "addons.json"));
  cpSync(join(REPO, "install.sh"), join(source, "install.sh"));
  for (const mod of readJson(join(source, "addons.json")).mods) {
    const target = join(source, "mods", mod, "main.js");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `export const mod = ${JSON.stringify(mod)};\n`);
  }
  // the dependencies the installer looks for
  mkdirSync(fakeBin, { recursive: true });
  for (const name of ["bun", "git"]) {
    writeFileSync(join(fakeBin, name), "#!/bin/sh\nexit 0\n");
    chmodSync(join(fakeBin, name), 0o755);
  }
  const shepherdr = join(root, ".config/herdr-app/data/shepherdr/installed.json");
  mkdirSync(dirname(shepherdr), { recursive: true });
  writeFileSync(shepherdr, JSON.stringify({ version: "3.1.33" }));
  const own = new Set<string>(readJson(join(source, "addons.json")).mods);
  const layout = readJson(join(source, "layouts/collie.json"));
  for (const mod of [...layoutMods(layout), ...Object.keys(readJson(join(source, "addons.json")).needs ?? {})]) {
    if (!own.has(mod)) mkdirSync(join(root, ".config/herdr-app/mods", mod), { recursive: true });
  }
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

const sandboxPath = (): string => `${BUN_DIR}:${fakeBin}:/usr/bin:/bin`;

type Result = { code: number; out: string; err: string };

async function spawn(args: string[], options: { env?: Record<string, string>; input?: string; cwd?: string } = {}): Promise<Result> {
  const child = Bun.spawn(args, {
    stdin: new TextEncoder().encode(options.input ?? ""), stdout: "pipe", stderr: "pipe",
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: { ...process.env as Record<string, string>, ...(options.env ?? {}) },
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { code, out, err };
}

async function runCli(args: string[], options: { source?: string; expected?: number; input?: string; path?: string } = {}): Promise<Result> {
  const result = await spawn([BUN, join(options.source ?? source, "bin/collie"), ...args], {
    input: options.input,
    env: {
      HOME: home,
      // bun keeps a cache of its own under HOME; that is the interpreter's, not the installer's.
      XDG_CACHE_HOME: join(base, "cache"),
      PATH: options.path ?? sandboxPath(),
    },
  });
  expect({ code: result.code, err: result.err }).toEqual({ code: options.expected ?? 0, err: result.err });
  return result;
}

/** The installed `collie` in this scratch root, not the source checkout's entry. */
const runInstalled = (args: string[], options: { input?: string; path?: string; env?: Record<string, string> } = {}): Promise<Result> =>
  spawn([BUN, join(root, ".local/bin/collie"), ...args], {
    input: options.input,
    env: {
      HOME: home,
      XDG_CACHE_HOME: join(base, "cache"),
      PATH: options.path ?? sandboxPath(),
      ...(options.env ?? {}),
    },
  });

const install = (extra: string[] = [], options: { expected?: number; path?: string } = {}): Promise<Result> =>
  runCli(["service", "install", "--root", root, "--yes", ...extra], options);

describe("the installer", () => {
  test("a fresh install's manifest and doctor are green", async () => {
    await install();
    const manifest = readJson(join(root, ".config/herdr-app/installed.collie.json"));
    expect(manifest.source).toBe(resolve(source));
    expect(Object.keys(manifest.files).length).toBeGreaterThan(5);
    for (const [relative, expected] of Object.entries(manifest.files as Record<string, string>)) {
      expect(sha256(join(root, relative))).toBe(expected);
    }
    for (const role of ["assistant.md", "driver.md"]) {
      expect(isFile(join(root, ".local/share/collie/templates", role))).toBe(true);
      expect(isFile(join(root, ".config/herdr-core/templates", role))).toBe(true);
    }
    for (const role of ["reviewer.md", "verifier.md"]) {
      expect(isFile(join(root, ".config/collie/roles", role))).toBe(true);
    }
    expect(readdirSync(join(root, ".config/collie/playbooks")).filter((name) => name.endsWith(".md")).length).toBeGreaterThan(0);
    expect(isFile(join(root, ".config/collie/skills/cli/SKILL.md"))).toBe(true);
    expect(existsSync(join(root, ".config/herdr-core/templates/dev"))).toBe(false);
    expect(isFile(join(root, ".local/bin/collie"))).toBe(true);
    const helper = join(root, ".local/bin/collie-sync");
    expect(isFile(helper)).toBe(true);
    expect(executable(helper)).toBe(true);
    const secret = join(root, ".local/bin/collie-secret");
    expect(isFile(secret)).toBe(true);
    expect(executable(secret)).toBe(true);
    expect(isFile(join(root, ".config/herdr-app/bin/collie-secret"))).toBe(true);
    expect(isFile(join(root, ".local/share/collie/service/main.ts"))).toBe(true);
    expect(isFile(join(root, ".local/share/collie/protocol/invariants.mjs"))).toBe(true);
    // The two query helpers are gone: the UI asks the installed `collie` for its inbox and receipts.
    expect(existsSync(join(root, ".config/herdr-app/bin/collie-receipts"))).toBe(false);
    expect(existsSync(join(root, ".config/herdr-app/bin/collie-inbox"))).toBe(false);
    expect(existsSync(join(root, ".config/herdr-app/bin/collie_service.py"))).toBe(false);
    expect(existsSync(join(root, ".local/bin/collie-task"))).toBe(false);
    const entry = join(root, ".config/herdr-app/bin/collie");
    expect(isFile(entry)).toBe(true);
    expect(executable(entry)).toBe(true);
    expect(readFileSync(join(root, ".local/state/collie/ruleset.json"))).toEqual(readFileSync(join(source, "protocol/fixtures/ruleset.json")));
    expect(existsSync(home)).toBe(false);
    // Nothing Collie runs is Python: the baselines the tests compare against are not installed.
    const shipped = Object.keys(manifest.files).filter((relative) => relative.endsWith(".py"));
    expect(shipped).toEqual([]);
    const result = await runCli(["service", "check", "--root", root]);
    expect(result.out).toContain("doctor: all checks passed");
  }, 30_000);

  test("doctor names the log file under COLLIE_STATE_DIR/HERDR_INBOX_STATE when set", async () => {
    await install();
    const state = join(base, "custom-state");
    mkdirSync(state, { recursive: true });
    cpSync(join(root, ".local/state/collie/ruleset.json"), join(state, "ruleset.json"));
    for (const key of ["COLLIE_STATE_DIR", "HERDR_INBOX_STATE"]) {
      const result = await spawn([BUN, join(source, "bin/collie-install"), "doctor", "--root", root], {
        env: { HOME: home, PATH: sandboxPath(), [key]: state },
      });
      expect(result.code).toBe(0);
      expect(result.out).toContain(`logs: ${join(state, "logs/service.jsonl")}`);
    }
  }, 30_000);

  test("install and the service unit follow a custom state env", async () => {
    const state = join(base, "custom-state-unit");
    const installResult = await spawn([BUN, join(source, "bin/collie-install"), "install", "--root", root, "--yes"], {
      env: { HOME: home, XDG_CACHE_HOME: join(base, "cache"), PATH: sandboxPath(), COLLIE_STATE_DIR: state },
    });
    expect({ code: installResult.code, err: installResult.err }).toEqual({ code: 0, err: "" });
    expect(isFile(join(state, "ruleset.json"))).toBe(true);
    const unitResult = await spawn([BUN, join(source, "bin/collie-install"), "service", "install", "--root", root], {
      env: { HOME: home, XDG_CACHE_HOME: join(base, "cache"), PATH: sandboxPath(), COLLIE_STATE_DIR: "", HERDR_INBOX_STATE: state },
    });
    expect({ code: unitResult.code, err: unitResult.err }).toEqual({ code: 0, err: "" });
    const unitFile = [
      join(root, "Library/LaunchAgents/dev.collie.service.plist"),
      join(root, ".config/systemd/user/collie.service"),
    ].find(isFile);
    expect(unitFile).toBeTruthy();
    expect(readFileSync(unitFile!, "utf8")).toContain(state);
  }, 30_000);

  test("the installed collie answers the UI's queries through the shared transport", async () => {
    await install();
    const env = { HOME: root, PATH: sandboxPath() };
    const entry = join(root, ".config/herdr-app/bin/collie");
    for (const args of [["inbox", "list"], ["receipt", "list", "--json"]]) {
      const result = await spawn([BUN, entry, ...args], { env });
      expect(result.err).not.toContain("ModuleNotFoundError");
      expect(result.err).toMatch(/can't reach collie service|collie service is not running/);
    }
  }, 30_000);

  test("the installed task lifecycle commands, and the ones that are gone", async () => {
    await install();
    const entry = join(root, ".config/herdr-app/bin/collie");
    const env = { HOME: root, PATH: sandboxPath() };
    for (const command of ["add", "list", "show", "start", "status", "ready", "accept", "done"]) {
      const result = await spawn([BUN, entry, "task", command, "--help"], { env });
      expect({ command, code: result.code }).toEqual({ command, code: 0 });
    }
    for (const command of ["merge", "fix", "review", "review-more", "reviewed", "verified", "reopen", "plan", "resume"]) {
      const result = await spawn([BUN, entry, "task", command, "--help"], { env });
      expect({ command, code: result.code }).toEqual({ command, code: 2 });
    }
  }, 30_000);

  test("the installed reply CLI loads without the source tree", async () => {
    await install();
    const result = await spawn([BUN, join(root, ".local/bin/collie"), "question", "answer", "--root", root,
      "--request-id", "req_test", "--option", "later", "--turn-id", "turn_test"], { env: { HOME: root, PATH: sandboxPath() } });
    expect(result.code).not.toBe(0);
    expect(result.err).toMatch(/can't reach collie service|collie service is not running/);
    expect(result.err).not.toContain("Cannot find module");
  }, 30_000);

  test("the installed task CLI finds the protocol, and says when it is missing", async () => {
    await install();
    const protocol = join(root, ".local/share/collie/protocol/task-commands.json");
    expect(isFile(protocol)).toBe(true);
    const env = { HOME: root, PATH: sandboxPath() };
    const found = await spawn([BUN, join(root, ".local/bin/collie"), "task", "list", "--json"], { env });
    expect(found.err).not.toContain("FileNotFoundError");
    expect(found.err).toContain("collie service is not running");
    unlinkSync(protocol);
    const missing = await spawn([BUN, join(root, ".local/bin/collie"), "task", "list", "--json"], { env });
    expect(missing.code).not.toBe(0);
    expect(missing.err).not.toContain("Traceback");
    expect(missing.err).toContain("task command protocol is not installed");
  }, 30_000);

  test("the installed task help reads the protocol", async () => {
    await install();
    for (const command of ["list", "ready"]) {
      const result = await spawn([BUN, join(root, ".local/bin/collie"), "task", command, "--help"], { env: { HOME: root, PATH: sandboxPath() } });
      expect({ command, code: result.code }).toEqual({ command, code: 0 });
      expect(result.out).toContain("usage:");
      expect(result.err).not.toContain("Traceback");
    }
  }, 30_000);

  test("an invalid task protocol is reported, not crashed on", async () => {
    await install();
    writeFileSync(join(root, ".local/share/collie/protocol/task-commands.json"), "{");
    const result = await spawn([BUN, join(root, ".local/bin/collie"), "task", "list", "--json"], { env: { HOME: root, PATH: sandboxPath() } });
    expect(result.code).toBe(2);
    expect(result.err).toContain("cannot read task command protocol");
    expect(result.err).not.toContain("Traceback");
  }, 30_000);

  test("service start keeps an isolated root offline", async () => {
    // An install into another HOME never touches this machine's service, and never waits for one.
    await install();
    const result = await runCli(["service", "start", "--root", root]);
    expect(result.err).toContain("belongs to");
  }, 30_000);

  test("the installed collie's service install works without addons.json beside the installer", async () => {
    await install();
    const result = await runInstalled(["service", "install", "--root", root, "--yes"]);
    expect({ code: result.code, err: result.err }).toEqual({ code: 0, err: "" });
    expect(result.out).toContain("doctor: all checks passed");
  }, 30_000);

  test("the installed collie's service install says what is missing when the source checkout is gone", async () => {
    await install();
    rmSync(source, { recursive: true, force: true });
    const result = await runInstalled(["service", "install", "--root", root, "--yes"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("addons.json");
    expect(result.err).toContain("source checkout");
  }, 30_000);

  test("service start says when the background unit is not installed", async () => {
    await install();
    mkdirSync(home, { recursive: true });
    const result = await runInstalled(["service", "start", "--root", home], { env: { HOME: home } });
    expect(result.code).toBe(2);
    expect(result.err).toContain("service unit");
    expect(result.err).toContain("collie service enable");
  }, 30_000);

  test("service start keeps the launcher's failure when the unit exists", async () => {
    await install();
    for (const relative of ["Library/LaunchAgents/dev.collie.service.plist", ".config/systemd/user/collie.service"]) {
      const unit = join(home, relative);
      mkdirSync(dirname(unit), { recursive: true });
      writeFileSync(unit, "");
    }
    for (const name of ["launchctl", "systemctl"]) {
      writeFileSync(join(fakeBin, name), "#!/bin/sh\necho 'Could not start service' >&2\nexit 1\n");
      chmodSync(join(fakeBin, name), 0o755);
    }
    const result = await runInstalled(["service", "start", "--root", home], { env: { HOME: home } });
    expect(result.code).toBe(1);
    expect(result.err).toContain("Could not start service");
    expect(result.err).not.toContain("collie service enable");
  }, 30_000);

  test("the installed background service starts", async () => {
    await install();
    const state = join(root, ".local/state/collie");
    const child = Bun.spawn([BUN, join(root, ".local/share/collie/service/main.ts")], {
      stdout: "pipe", stderr: "pipe",
      // Its own port: this machine's own service may be listening on the default one, and a service
      // that cannot listen does not run.
      env: { ...process.env as Record<string, string>, HOME: root, HERDR_INBOX_STATE: state, HERDR_INBOX_RULESET: join(state, "ruleset.json"), COLLIE_API_PORT: "0" },
    });
    let early: { out: string; err: string } | null = null;
    const exited = await Promise.race([
      child.exited.then(() => true),
      Bun.sleep(2000).then(() => false),
    ]);
    if (exited) early = { out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() };
    child.kill();
    const err = early ? early.err : await new Response(child.stderr).text();
    if (early) throw new Error(`service exited early (${child.exitCode})\n${early.out}\n${early.err}`);
    expect(err).toContain("collie service ready");
    expect(isDir(join(state, "incoming"))).toBe(true);
    // It says where it listens, and the address is one it was given.
    const api = readJson(join(state, "api.json"));
    expect(api.state_dir).toBe(state);
    expect(Number(api.port)).toBeGreaterThan(0);
  }, 30_000);

  test("install.sh and --dry-run change nothing", async () => {
    const dry = await spawn([join(source, "install.sh"), "--root", root, "--dry-run"], { env: { HOME: home, PATH: sandboxPath() } });
    expect({ code: dry.code, err: dry.err }).toEqual({ code: 0, err: dry.err });
    expect(existsSync(join(root, ".config/herdr-app/installed.collie.json"))).toBe(false);
    expect(existsSync(join(root, ".config/herdr-core"))).toBe(false);
    await install();
  }, 30_000);

  test("update replaces an unmodified file and keeps a backup", async () => {
    await install();
    const relative = ".config/herdr-app/layouts/collie.json";
    const target = join(root, relative);
    const original = readFileSync(target);
    const layout = readJson(join(source, "layouts/collie.json"));
    layout.title = "v2";
    writeFileSync(join(source, "layouts/collie.json"), JSON.stringify(layout));
    await runCli(["service", "update", "--root", root, "--yes"]);
    expect(readJson(target).title).toBe("v2");
    const backups = join(root, ".config/herdr-app/.collie-backup");
    const saved = existsSync(backups)
      ? readdirSync(backups).map((stamp) => join(backups, stamp, "layouts/collie.json")).filter(isFile)
      : [];
    expect(saved.some((path) => readFileSync(path).equals(original))).toBe(true);
    expect(readJson(join(root, ".config/herdr-app/installed.collie.json")).files[relative]).toBe(sha256(target));
  }, 30_000);

  test("an app-rewritten layout is replaced on update, not held as .new", async () => {
    await install();
    const relative = ".config/herdr-app/layouts/collie.json";
    const target = join(root, relative);
    // What Herdr does when it saves the window: adds runtime terminal blocks and rewrites
    // weights as float32.
    const rewritten = readJson(target);
    const floats = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(floats);
      if (!value || typeof value !== "object") return;
      const record = value as Record<string, unknown>;
      for (const [key, child] of Object.entries(record)) {
        if (key === "weight" && typeof child === "number") record[key] = Math.fround(child);
        else floats(child);
      }
    };
    floats(rewritten);
    rewritten.children.push({ id: "app-term", type: "block", content: { terminal: "t1" } });
    writeFileSync(target, JSON.stringify(rewritten));
    const rewrittenBytes = readFileSync(target);

    // Nothing changed upstream: the app-rewritten copy stays as it is.
    await runCli(["service", "update", "--root", root, "--yes"]);
    expect(readFileSync(target).equals(rewrittenBytes)).toBe(true);
    expect(existsSync(`${target}.new`)).toBe(false);

    // Upstream changes the layout: the app-rewritten old copy is replaced, not sent to review.
    const layout = readJson(join(source, "layouts/collie.json"));
    layout.title = "v2";
    writeFileSync(join(source, "layouts/collie.json"), JSON.stringify(layout));
    await runCli(["service", "update", "--root", root, "--yes"]);
    expect(readJson(target).title).toBe("v2");
    expect(existsSync(`${target}.new`)).toBe(false);
    const backups = join(root, ".config/herdr-app/.collie-backup");
    const saved = existsSync(backups)
      ? readdirSync(backups).map((stamp) => join(backups, stamp, "layouts/collie.json")).filter(isFile)
      : [];
    expect(saved.some((path) => readFileSync(path).equals(rewrittenBytes))).toBe(true);
    const manifest = readJson(join(root, ".config/herdr-app/installed.collie.json"));
    expect(manifest.layouts[relative]).toBeTypeOf("string");
    expect(manifest.files[relative]).toBe(sha256(target));
    await runCli(["service", "check", "--root", root]);
  }, 30_000);

  test("a modified file gets a .new and doctor fails", async () => {
    await install();
    const target = join(root, ".config/herdr-app/layouts/collie.json");
    const local = readJson(target);
    local.local = true;
    writeFileSync(target, JSON.stringify(local));
    const incoming = readJson(join(source, "layouts/collie.json"));
    incoming.title = "upstream";
    writeFileSync(join(source, "layouts/collie.json"), JSON.stringify(incoming));
    await runCli(["service", "update", "--root", root, "--yes"], { expected: 1 });
    expect(readJson(target).local).toBe(true);
    expect(readJson(join(root, ".config/herdr-app/layouts/collie.json.new")).title).toBe("upstream");
    const result = await runCli(["service", "check", "--root", root], { expected: 1 });
    expect(result.out).toContain("pending update");
  }, 30_000);

  test("apply pending keeps locally modified files and clears doctor's pending report", async () => {
    await install();
    const roleRel = ".config/collie/roles/reviewer.md";
    const roleTarget = join(root, roleRel);
    const roleInstalled = sha256(roleTarget);
    writeFileSync(roleTarget, "local notes\n");
    writeFileSync(join(source, "defaults/roles/reviewer.md"), "upstream notes\n");
    const layoutRel = ".config/herdr-app/layouts/collie.json";
    const layoutTarget = join(root, layoutRel);
    const local = readJson(layoutTarget);
    local.local = true;
    writeFileSync(layoutTarget, JSON.stringify(local));
    const incoming = readJson(join(source, "layouts/collie.json"));
    incoming.title = "upstream";
    writeFileSync(join(source, "layouts/collie.json"), JSON.stringify(incoming));
    await runCli(["service", "update", "--root", root, "--yes"], { expected: 1 });
    expect(readFileSync(`${roleTarget}.new`, "utf8")).toBe("upstream notes\n");
    expect(readJson(`${layoutTarget}.new`).title).toBe("upstream");
    let manifest = readJson(join(root, ".config/herdr-app/installed.collie.json"));
    expect(manifest.files[roleRel]).toBe(roleInstalled);
    expect(manifest.pending[roleRel].sha256).toBe(sha256(`${roleTarget}.new`));
    expect(manifest.pending[layoutRel].sha256).toBe(sha256(`${layoutTarget}.new`));
    const before = await runCli(["service", "check", "--root", root], { expected: 1 });
    expect(before.out).toContain(`pending update requires review: ${roleTarget}.new`);
    expect(before.out).toContain(`pending update requires review: ${layoutTarget}.new`);
    expect(before.out).toContain(`modified ${roleTarget}`);
    const applied = await runCli(["service", "install", "--apply-pending", "--root", root, "--yes"], { expected: 1 });
    expect(applied.out).toContain("keep modified");
    expect(existsSync(`${roleTarget}.new`)).toBe(false);
    expect(existsSync(`${layoutTarget}.new`)).toBe(false);
    expect(readFileSync(roleTarget, "utf8")).toBe("local notes\n");
    expect(readJson(layoutTarget).local).toBe(true);
    manifest = readJson(join(root, ".config/herdr-app/installed.collie.json"));
    expect(manifest.pending).toBeUndefined();
    expect(manifest.files[roleRel]).toBe(roleInstalled);
    const after = await runCli(["service", "check", "--root", root], { expected: 1 });
    expect(after.out).not.toContain("pending update");
    expect(after.out).toContain(`modified ${roleTarget}`);
  }, 30_000);

  test("apply pending keeps an unreadable layout target", async () => {
    await install();
    const relative = ".config/herdr-app/layouts/collie.json";
    const target = join(root, relative);
    const local = readJson(target);
    local.local = true;
    writeFileSync(target, JSON.stringify(local));
    const incoming = readJson(join(source, "layouts/collie.json"));
    incoming.title = "upstream";
    writeFileSync(join(source, "layouts/collie.json"), JSON.stringify(incoming));
    await runCli(["service", "update", "--root", root, "--yes"], { expected: 1 });
    writeFileSync(target, "not json\n");
    const result = await runCli(["service", "install", "--apply-pending", "--root", root, "--yes"], { expected: 1 });
    expect(result.out).toContain("keep modified");
    expect(readFileSync(target, "utf8")).toBe("not json\n");
    expect(existsSync(`${target}.new`)).toBe(false);
    const check = await runCli(["service", "check", "--root", root], { expected: 1 });
    expect(check.out).not.toContain("pending update");
  }, 30_000);

  test("apply pending refuses a .new whose hash differs from the manifest", async () => {
    await install();
    const relative = ".config/collie/roles/reviewer.md";
    const target = join(root, relative);
    const installed = readFileSync(target);
    writeFileSync(target, "local notes\n");
    writeFileSync(join(source, "defaults/roles/reviewer.md"), "upstream notes\n");
    await runCli(["service", "update", "--root", root, "--yes"], { expected: 1 });
    writeFileSync(target, installed);
    writeFileSync(`${target}.new`, "tampered\n");
    const result = await runCli(["service", "install", "--apply-pending", "--root", root, "--yes"]);
    expect(result.out).toContain("hash differs from manifest");
    expect(readFileSync(target)).toEqual(installed);
    expect(existsSync(`${target}.new`)).toBe(false);
    const check = await runCli(["service", "check", "--root", root]);
    expect(check.out).not.toContain("pending update");
    expect(check.out).toContain("doctor: all checks passed");
  }, 30_000);

  test("apply pending replaces a target whose hash still matches the manifest", async () => {
    await install();
    const relative = ".config/collie/roles/reviewer.md";
    const target = join(root, relative);
    const installed = readFileSync(target);
    const original = sha256(target);
    writeFileSync(target, "local notes\n");
    writeFileSync(join(source, "defaults/roles/reviewer.md"), "upstream notes\n");
    await runCli(["service", "update", "--root", root, "--yes"], { expected: 1 });
    writeFileSync(target, installed);
    const result = await runCli(["service", "install", "--apply-pending", "--root", root, "--yes"]);
    expect(result.out).toContain("apply pending");
    expect(readFileSync(target, "utf8")).toBe("upstream notes\n");
    expect(existsSync(`${target}.new`)).toBe(false);
    const manifest = readJson(join(root, ".config/herdr-app/installed.collie.json"));
    expect(manifest.files[relative]).toBe(sha256(target));
    expect(manifest.files[relative]).not.toBe(original);
    expect(manifest.pending).toBeUndefined();
    const backups = join(root, ".config/herdr-app/.collie-backup");
    const saved = existsSync(backups)
      ? readdirSync(backups).map((stamp) => join(backups, stamp, "external", relative)).filter(isFile)
      : [];
    expect(saved.some((path) => sha256(path) === original)).toBe(true);
    const check = await runCli(["service", "check", "--root", root]);
    expect(check.out).toContain("doctor: all checks passed");
  }, 30_000);

  test("apply pending discards a .new the manifest does not record", async () => {
    await install();
    const relative = ".config/collie/roles/reviewer.md";
    const target = join(root, relative);
    const installed = readFileSync(target);
    writeFileSync(`${target}.new`, "stray\n");
    const result = await runCli(["service", "install", "--apply-pending", "--root", root, "--yes"]);
    expect(result.out).toContain("not recorded in manifest");
    expect(readFileSync(target)).toEqual(installed);
    expect(existsSync(`${target}.new`)).toBe(false);
    const check = await runCli(["service", "check", "--root", root]);
    expect(check.out).toContain("doctor: all checks passed");
  }, 30_000);

  test("discard pending removes only the .new and clears doctor's pending report", async () => {
    await install();
    const relative = ".config/collie/roles/reviewer.md";
    const target = join(root, relative);
    writeFileSync(target, "local notes\n");
    writeFileSync(join(source, "defaults/roles/reviewer.md"), "upstream notes\n");
    await runCli(["service", "update", "--root", root, "--yes"], { expected: 1 });
    const installedHash = readJson(join(root, ".config/herdr-app/installed.collie.json")).files[relative];
    const result = await runCli(["service", "install", "--discard-pending", "--root", root, "--yes"], { expected: 1 });
    expect(result.out).toContain("discard pending");
    expect(existsSync(`${target}.new`)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("local notes\n");
    const manifest = readJson(join(root, ".config/herdr-app/installed.collie.json"));
    expect(manifest.pending).toBeUndefined();
    expect(manifest.files[relative]).toBe(installedHash);
    const check = await runCli(["service", "check", "--root", root], { expected: 1 });
    expect(check.out).not.toContain("pending update");
    expect(check.out).toContain(`modified ${target}`);
  }, 30_000);

  test("an unmanaged conflict needs --adopt, and is backed up", async () => {
    const target = join(root, ".config/herdr-app/layouts/collie.json");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '{"mine": true}\n');
    await install([], { expected: 2 });
    expect(readJson(target)).toEqual({ mine: true });
    await install(["--adopt"]);
    const backups = join(root, ".config/herdr-app/.collie-backup");
    const saved = existsSync(backups)
      ? readdirSync(backups).map((stamp) => join(backups, stamp, "layouts/collie.json")).filter(isFile)
      : [];
    expect(saved.some((path) => JSON.stringify(readJson(path)) === JSON.stringify({ mine: true }))).toBe(true);
  }, 30_000);

  test("keys: keep and ours", async () => {
    const addonsPath = join(source, "addons.json");
    const addons = readJson(addonsPath);
    addons.keys = { "ctrl-shift-l": "layout inbox" };
    writeFileSync(addonsPath, JSON.stringify(addons));
    const keys = join(root, ".config/herdr-app/keys.json");
    writeFileSync(keys, JSON.stringify({ "ctrl-shift-l": "mine", existing: 1 }));
    await install(["--keys", "keep"]);
    expect(readJson(keys)["ctrl-shift-l"]).toBe("mine");
    await runCli(["service", "update", "--root", root, "--yes", "--keys", "ours"]);
    expect(readJson(keys)).toEqual({ "ctrl-shift-l": "layout inbox", existing: 1 });
  }, 30_000);

  test("keys: ask requires and accepts an explicit choice", async () => {
    const addonsPath = join(source, "addons.json");
    const addons = readJson(addonsPath);
    addons.keys = { "ctrl-shift-l": "layout inbox" };
    writeFileSync(addonsPath, JSON.stringify(addons));
    const keys = join(root, ".config/herdr-app/keys.json");
    writeFileSync(keys, JSON.stringify({ "ctrl-shift-l": "mine" }));
    await install([], { expected: 2 });
    expect(readJson(keys)["ctrl-shift-l"]).toBe("mine");
    await runCli(["service", "install", "--root", root], { input: "o\ny\n" });
    expect(readJson(keys)["ctrl-shift-l"]).toBe("layout inbox");
  }, 30_000);

  test("a missing dependency stops before any write", async () => {
    unlinkSync(join(fakeBin, "bun"));
    // No bun at all on this PATH: not the fake one, and not the real one standing in for it.
    const result = await install([], { expected: 2, path: `${fakeBin}:/usr/bin:/bin` });
    expect(result.err).toContain("missing dependency");
    expect(existsSync(join(root, ".config/herdr-app/installed.collie.json"))).toBe(false);
    expect(existsSync(join(root, ".config/herdr-core"))).toBe(false);
  }, 30_000);

  test("uninstall removes clean files, pending .new files and preserves modified ones", async () => {
    await install();
    const layout = join(root, ".config/herdr-app/layouts/collie.json");
    const template = join(root, ".config/herdr-core/templates/assistant.md");
    writeFileSync(template, "local notes\n");
    writeFileSync(join(source, "templates/assistant.md"), "upstream notes\n");
    await runCli(["service", "update", "--root", root, "--yes"], { expected: 1 });
    expect(readJson(join(root, ".config/herdr-app/installed.collie.json")).pending[".config/herdr-core/templates/assistant.md"]).toBeDefined();
    writeFileSync(`${layout}.new`, "stray\n");
    await runCli(["service", "remove", "--root", root, "--dry-run"]);
    expect(existsSync(layout)).toBe(true);
    expect(existsSync(`${template}.new`)).toBe(true);
    expect(existsSync(`${layout}.new`)).toBe(true);
    await runCli(["service", "remove", "--root", root, "--yes"]);
    expect(existsSync(layout)).toBe(false);
    expect(existsSync(`${layout}.new`)).toBe(false);
    expect(readFileSync(template, "utf8")).toBe("local notes\n");
    expect(existsSync(`${template}.new`)).toBe(false);
    const manifest = readJson(join(root, ".config/herdr-app/installed.collie.json"));
    expect(Object.keys(manifest.files)).toContain(".config/herdr-core/templates/assistant.md");
    expect(Object.keys(manifest.files)).not.toContain(".config/herdr-app/layouts/collie.json");
    expect(manifest.pending).toBeUndefined();
    expect(existsSync(join(root, ".local/state/collie"))).toBe(true);
  }, 30_000);

  test("install replaces the old shepherdr chat hooks", async () => {
    const path = join(root, ".claude/settings.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      hooks: { SessionStart: [{ hooks: [
        { type: "command", command: "sh '/Users/x/.config/herdr-app/mods/chat/session-note.sh'", timeout: 10 },
        { type: "command", command: "echo keep", timeout: 1 },
      ] }] },
    }));
    await install();
    const data = readJson(path);
    const commands = data.hooks.SessionStart.flatMap((entry: any) => (entry.hooks ?? []).map((hook: any) => hook.command ?? ""));
    expect(commands.some((command: string) => command.includes("/mods/chat/session-note.sh"))).toBe(false);
    expect(commands.some((command: string) => command.includes("/mods/collie-chat/session-note.sh"))).toBe(true);
    expect(commands).toContain("echo keep");
  }, 30_000);

  test("collie-sync: check, dry-run and copy", async () => {
    const library = join(source, "lib/shared.js");
    mkdirSync(dirname(library), { recursive: true });
    writeFileSync(library, "export const value = 1;\n");
    const copies = join(source, "lib/COPIES");
    writeFileSync(copies, `${readFileSync(copies, "utf8")}shared.js: collie-chat\n`);
    const env = { HOME: home };
    const command = [BUN, join(source, "bin/collie-sync"), "--root", source];
    expect((await spawn([...command, "--check"], { env })).code).toBe(1);
    expect((await spawn([...command, "--dry-run"], { env })).code).toBe(0);
    const copied = join(source, "mods/collie-chat/lib/shared.js");
    expect(existsSync(copied)).toBe(false);
    expect((await spawn(command, { env })).code).toBe(0);
    expect(readFileSync(copied, "utf8")).toBe(readFileSync(library, "utf8"));
    expect((await spawn([...command, "--check"], { env })).code).toBe(0);
  }, 30_000);
});
