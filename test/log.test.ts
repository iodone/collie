import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildRecord, fingerprintOf, normalizeError, normalizeMessage, stripAnsi } from "../core/log.js";
import {
  appendRecord, crashGroups, createLogger, currentLogFile, dayLogDir, installCrashHandlers, logDateKey, mergeIncoming,
  migrateLegacyLogs, pruneLogs, readRecords, rotateLogs, writeIncoming,
} from "../service/log.ts";
import { CollieService, resolveStateDir } from "../service/main.ts";
import { serveApi } from "./support/api.ts";

const REPO = resolve(import.meta.dir, "..");
const CLI = join(REPO, "bin", "collie");
const ruleset = await Bun.file(join(REPO, "protocol/fixtures/ruleset.json")).json();

const paths: string[] = [];
const scratch = (): string => {
  const path = mkdtempSync(join(tmpdir(), "collie-log-"));
  paths.push(path);
  return path;
};
afterEach(() => { while (paths.length) rmSync(paths.pop()!, { recursive: true, force: true }); });

const FIXED = { source: "service", component: "service", version: "1.2.3", pid: 4242, os: "linux", surface: "service" };

function stackError(message: string, file: string, line: number, fn = "runTask"): Error {
  const error = new Error(message);
  error.stack = `Error: ${message}\n    at ${fn} (${file}:${line}:${line + 3})\n    at handler (/Users/other/checkout/main.js:${line + 9}:2)`;
  return error;
}

async function cli(args: string[], env: Record<string, string> = {}, cwd = REPO, script = CLI): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([process.execPath, script, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { code, out, err };
}

const lines = (text: string): any[] => text.split("\n").filter(Boolean).map((line) => JSON.parse(line));

describe("the one log record shape", () => {
  test("fixed keys, ids, environment and ANSI-free text", () => {
    const record = buildRecord({
      event: "chat.opened", level: "info", space: "sp1", task_ref: "COLL-6", decision_ref: "dc_1",
      receipt_ref: "rc_1", turn_id: "tu_1", machine: "laptop", msg: "\u001b[31mopened\u001b[0m",
    }, { ...FIXED, now: new Date("2026-01-02T03:04:05.000Z") });
    expect(record).toMatchObject({
      ts: "2026-01-02T03:04:05.000Z", level: "info", event: "chat.opened", source: "service",
      version: "1.2.3", pid: 4242, space: "sp1", task_ref: "COLL-6", decision_ref: "dc_1",
      receipt_ref: "rc_1", turn_id: "tu_1", machine: "laptop", os: "linux", surface: "service",
    });
    expect(record.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(record.msg).toBe("opened");
    expect(stripAnsi("\u001b[32mok\u001b[0m \u001b]0;title\u0007done")).toBe("ok done");
  });

  test("errors carry error_class and a normalized stack", () => {
    const normalized = normalizeError(stackError("boom 12345", "/Users/alice/repo/app.js", 12));
    expect(normalized.error_class).toBe("Error");
    expect(normalized.stack).not.toContain("/Users/alice");
    expect(normalized.stack).toContain("app.js");
    expect(normalized.frames[0]).toBe("runTask@app.js");
    expect(normalized.frames[1]).toBe("handler@main.js");
  });

  test("fingerprints collapse repeats across paths, numbers and ids", () => {
    const first = buildRecord({
      error: stackError("job 111 failed for /var/tmp/run-111/a.js", "/Users/alice/one/worker.js", 7),
      event: "tick.failed",
    }, FIXED);
    const second = buildRecord({
      error: stackError("job 999 failed for /var/tmp/run-999/b.js", "/Users/bob/two/worker.js", 71),
      event: "tick.failed",
    }, FIXED);
    expect(first.error_class).toBe("Error");
    expect(first.stack).not.toContain("/Users/alice");
    expect(first.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(second.fingerprint).toBe(first.fingerprint);

    const other = buildRecord({ error: new TypeError("job 111 failed"), event: "tick.failed" }, FIXED);
    expect(other.fingerprint).not.toBe(first.fingerprint);
    expect(fingerprintOf({ error_class: "RangeError", message: "bad id 12345", source: "service" }))
      .toBe(fingerprintOf({ error_class: "RangeError", message: "bad id 67890", source: "service" }));
    const readA = buildRecord({ source: "crash", event: "enoent", error_class: "Error", error_message: "ENOENT: no such file or directory, open '/Users/John Read'" }, FIXED);
    const readB = buildRecord({ source: "crash", event: "enoent", error_class: "Error", error_message: "ENOENT: no such file or directory, open '/Users/Bob Write'" }, FIXED);
    expect(readA.msg).toBe("ENOENT: no such file or directory, open '~'");
    expect(readB.msg).toBe("ENOENT: no such file or directory, open '~'");
    expect(readA.fingerprint).toBe(readB.fingerprint);
    const readForA = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed to open /Users/John Read for reading" }, FIXED);
    const readForB = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed to open /Users/Bob Write for reading" }, FIXED);
    expect(readForA.msg).toBe("failed to open ~ for reading");
    expect(readForB.msg).toBe("failed to open ~ for reading");
    expect(readForA.fingerprint).toBe(readForB.fingerprint);
    const invalidA = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed to open /Users/John Read Invalid argument" }, FIXED);
    const invalidB = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed to open /Users/Bob Write Invalid argument" }, FIXED);
    expect(invalidA.msg).toBe("failed to open ~ Invalid argument");
    expect(invalidB.msg).toBe("failed to open ~ Invalid argument");
    expect(invalidA.fingerprint).toBe(invalidB.fingerprint);
    const bergA = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed at /Users/John Read van der Berg/app.js" }, FIXED);
    const bergB = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed at /Users/Alice Smith van der Berg/app.js" }, FIXED);
    expect(bergA.msg).toBe("failed at app.js");
    expect(bergB.msg).toBe("failed at app.js");
    expect(bergA.fingerprint).toBe(bergB.fingerprint);
    const appA = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed at /Users/John Read app.js" }, FIXED);
    const appB = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed at /Users/John Read main.js" }, FIXED);
    expect(appA.msg).toBe("failed at ~ app.js");
    expect(appB.msg).toBe("failed at ~ main.js");
    expect(appA.fingerprint).not.toBe(appB.fingerprint);
    const upperA = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed at /Users/John Read App.js" }, FIXED);
    const upperB = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed at /Users/John Read Main.js" }, FIXED);
    expect(upperA.msg).toBe("failed at ~ App.js");
    expect(upperB.msg).toBe("failed at ~ Main.js");
    const otherFiles = ["app.vue", "app.svelte", "app.app"].map((file) => buildRecord({
      source: "crash", event: "open", error_class: "Error", error_message: `failed at /Users/John Read ${file}`,
    }, FIXED));
    expect(otherFiles.map((record) => record.msg)).toEqual(["failed at ~ app.vue", "failed at ~ app.svelte", "failed at ~ app.app"]);
    const artifactFiles = ["app.js.map", "server.pid", "build.out", "run.err", "app.sock", "cache.shm"].map((file) => buildRecord({
      source: "crash", event: "open", error_class: "Error", error_message: `failed at /Users/John Read ${file}`,
    }, FIXED));
    expect(artifactFiles.map((record) => record.msg)).toEqual(["failed at ~ app.js.map", "failed at ~ server.pid", "failed at ~ build.out", "failed at ~ run.err", "failed at ~ app.sock", "failed at ~ cache.shm"]);
    expect(new Set(artifactFiles.map((record) => record.fingerprint)).size).toBe(6);
    const dottedA = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed at /Users/An de.Vries" }, FIXED);
    const dottedB = buildRecord({ source: "crash", event: "open", error_class: "Error", error_message: "failed at /Users/John Read van.app" }, FIXED);
    expect(dottedA.msg).toBe("failed at ~");
    expect(dottedB.msg).toBe("failed at ~");
    expect(new Set([appA.fingerprint, appB.fingerprint, upperA.fingerprint, upperB.fingerprint, ...otherFiles.map((record) => record.fingerprint)]).size).toBe(7);
  });

  test("paths with spaces and home folders never leak user names into a record", () => {
    const spaced = normalizeError(stackError(
      "failed reading /Users/alice/My Documents/app/main.js",
      "/Users/alice/My Documents/app/main.js",
      10,
    ));
    expect(spaced.stack).not.toContain("alice");
    expect(spaced.stack).not.toContain("My Documents");
    expect(spaced.stack).toContain("at runTask (app/main.js:10:13)");
    expect(spaced.frames[0]).toBe("runTask@main.js");
    expect(normalizeMessage("ENOENT: open '/Users/alice/My Documents/app.js'")).toBe("ENOENT: open 'app.js'");
    expect(normalizeMessage("failed to open /Users/alice/My Documents/app.js for reading")).toBe("failed to open app.js for reading");
    expect(normalizeMessage("failed cwd=/Users/alice/proj")).toBe("failed cwd=proj");
    expect(normalizeMessage("spawn --root=/Users/alice")).toBe("spawn --root=~");
    expect(normalizeMessage("failed open(/Users/alice/My Documents/app.js)")).toBe("failed open(app.js)");
    expect(normalizeMessage("see https://example.com/users/alice/app.js")).toBe("see https://example.com/users/alice/app.js");
    expect(normalizeMessage("open C:\\users\\alice\\app.js")).toBe("open app.js");
    expect(normalizeMessage("failed at /Users/John Smith")).toBe("failed at ~");
    expect(normalizeMessage("failed at C:\\Users\\John Smith")).toBe("failed at ~");
    expect(normalizeMessage("cannot read /Users/alice because it is gone")).toBe("cannot read ~ because it is gone");
    expect(normalizeMessage("failed at /Users/John Smith while loading")).toBe("failed at ~ while loading");
    expect(normalizeMessage("cannot read /Users/alice because /tmp/x is gone")).toBe("cannot read ~ because x is gone");
    expect(normalizeMessage("failed to match /Users/alice with /home/bob")).toBe("failed to match ~ with ~");
    expect(normalizeMessage("cannot read /Users/alice Permission denied")).toBe("cannot read ~ Permission denied");
    expect(normalizeMessage("failed at /Users/john smith/app.js")).toBe("failed at app.js");
    expect(normalizeMessage("failed at /Users/John van der Berg/app.js")).toBe("failed at app.js");
    expect(normalizeMessage("failed at /Users/john paul smith/app.js")).toBe("failed at app.js");
    expect(normalizeMessage("failed at /Users/John paul smith/app.js")).toBe("failed at app.js");
    expect(normalizeMessage("failed at /Users/john paul smith/My Documents/app.js")).toBe("failed at app.js");
    expect(normalizeMessage("failed at /Users/john Smith")).toBe("failed at ~");
    expect(normalizeMessage("path /Users/jean-luc Picard")).toBe("path ~");
    expect(normalizeMessage("cannot read /Users/John and Smith/x is gone")).toBe("cannot read ~ and Smith/x is gone");
    expect(normalizeMessage("open /Users/alice to/from the file")).toBe("open ~ to/from the file");
    expect(normalizeMessage("open /Users/alice to/from foo/bar.js")).toBe("open ~ to/from foo/bar.js");
    expect(normalizeMessage("open /Users/alice in/of foo/bar.js")).toBe("open ~ in/of foo/bar.js");
    expect(normalizeMessage("failed at /Users/john in/My Documents/app.js")).toBe("failed at app.js");
    expect(normalizeMessage("cannot read /Users/alice Error reading config")).toBe("cannot read ~ Error reading config");
    expect(normalizeMessage("failed at /Users/john Error opening")).toBe("failed at ~ Error opening");
    expect(normalizeMessage("cannot read /Users/alice Error opening file")).toBe("cannot read ~ Error opening file");
    expect(normalizeMessage("failed /Users/alice Error opening file")).toBe("failed ~ Error opening file");
    expect(normalizeMessage("failed /Users/alice Error writing output")).toBe("failed ~ Error writing output");
    expect(normalizeMessage("cannot read /Users/alice Unexpected token")).toBe("cannot read ~ Unexpected token");
    expect(normalizeMessage("open /Users/alice Read: timeout")).toBe("open ~ Read: timeout");
    expect(normalizeMessage("open /Users/alice Write: timeout")).toBe("open ~ Write: timeout");
    expect(normalizeMessage("cannot read /Users/alice Error: no such file")).toBe("cannot read ~ Error: no such file");
    expect(normalizeMessage("cannot read /Users/alice Invalid: no such file")).toBe("cannot read ~ Invalid: no such file");
    expect(normalizeMessage("failed at /Users/alice Error, retry later")).toBe("failed at ~ Error, retry later");
    expect(normalizeMessage("open(/Users/alice Read)")).toBe("open(~)");
    expect(normalizeMessage("ENOENT: no such file or directory, open '/Users/John Read'")).toBe("ENOENT: no such file or directory, open '~'");
    expect(normalizeMessage("EACCES: permission denied, scandir '/Users/Ann Close'")).toBe("EACCES: permission denied, scandir '~'");
    expect(normalizeMessage("EPERM: operation not permitted, mkdir '/Users/Mary Save'")).toBe("EPERM: operation not permitted, mkdir '~'");
    expect(normalizeMessage("cannot access /Users/John Read: EACCES")).toBe("cannot access ~: EACCES");
    expect(normalizeMessage('open "/Users/John Read"')).toBe('open "~"');
    expect(normalizeMessage("failed to open /Users/John Read for reading")).toBe("failed to open ~ for reading");
    expect(normalizeMessage("cannot read /Users/John Read because it is gone")).toBe("cannot read ~ because it is gone");
    expect(normalizeMessage("open /Users/John Read failed: EACCES")).toBe("open ~ failed: EACCES");
    expect(normalizeMessage("open </Users/John Read>")).toBe("open <~>");
    expect(normalizeMessage("open {/Users/John Read}")).toBe("open {~}");
    expect(normalizeMessage("failed to open /Users/John Read Invalid argument")).toBe("failed to open ~ Invalid argument");
    expect(normalizeMessage("cannot read /Users/John Read Error reading config")).toBe("cannot read ~ Error reading config");
    expect(normalizeMessage("open /Users/John Read /tmp/x")).toBe("open ~ x");
    expect(normalizeMessage("open /Users/John Read 404")).toBe("open ~ #");
    expect(normalizeMessage("open /Users/John Read - ENOENT")).toBe("open ~ - ENOENT");
    expect(normalizeMessage("open '/Users/John Read Invalid'")).toBe("open '~ Invalid'");
    expect(normalizeMessage("open /Users/John Read timeout")).toBe("open ~ timeout");
    expect(normalizeMessage("failed at /Users/John Read van der Berg/app.js")).toBe("failed at app.js");
    expect(normalizeMessage("failed at /Users/John Read de la Cruz")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Do smith")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/An de Vries")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read bin Ali")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read app.js")).toBe("failed at ~ app.js");
    expect(normalizeMessage("failed at /Users/John Read main.js")).toBe("failed at ~ main.js");
    expect(normalizeMessage("failed at /Users/John Read config.json")).toBe("failed at ~ config.json");
    expect(normalizeMessage("failed at /Users/John Read App.js")).toBe("failed at ~ App.js");
    expect(normalizeMessage("failed at /Users/John Read Main.js")).toBe("failed at ~ Main.js");
    expect(normalizeMessage("failed at /Users/John Read app.vue")).toBe("failed at ~ app.vue");
    expect(normalizeMessage("failed at /Users/John Read app.svelte")).toBe("failed at ~ app.svelte");
    expect(normalizeMessage("failed at /Users/John Read app.astro")).toBe("failed at ~ app.astro");
    expect(normalizeMessage("failed at /Users/John Read app.app")).toBe("failed at ~ app.app");
    expect(normalizeMessage("failed at /Users/John Read app.js.map")).toBe("failed at ~ app.js.map");
    expect(normalizeMessage("failed at /Users/John Read server.pid")).toBe("failed at ~ server.pid");
    expect(normalizeMessage("failed at /Users/John Read build.out")).toBe("failed at ~ build.out");
    expect(normalizeMessage("failed at /Users/John Read run.err")).toBe("failed at ~ run.err");
    expect(normalizeMessage("failed at /Users/John Read app.sock")).toBe("failed at ~ app.sock");
    expect(normalizeMessage("failed at /Users/John Read cache.shm")).toBe("failed at ~ cache.shm");
    expect(normalizeMessage("failed at /Users/John Read de.json")).toBe("failed at ~ de.json");
    expect(normalizeMessage("failed at /Users/John Read la.json")).toBe("failed at ~ la.json");
    expect(normalizeMessage("open /Users/An de.Vries van.app")).toBe("open ~");
    expect(normalizeMessage("failed at /Users/John Read bin.app")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read bin.json")).toBe("failed at ~ bin.json");
    expect(normalizeMessage("failed at /Users/John Read van.vue")).toBe("failed at ~ van.vue");
    expect(normalizeMessage("open /Users/An de.Vries app.js")).toBe("open ~ app.js");
    expect(normalizeMessage("open /Users/John Read o.brien app.js")).toBe("open ~ app.js");
    expect(normalizeMessage("failed at /Users/An de.Vries")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read o.brien")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read st.clair")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read smith.jr")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read ann.marie")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read bin.ali")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read van.app")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/An Timeout app.js")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/alice app.js")).toBe("failed at ~");
    expect(normalizeMessage("open /Users/John Read timeout app.js")).toBe("open ~ timeout app.js");
    expect(normalizeMessage("open /Users/An de.Vries server.pid John Smith")).toBe("open ~ server.pid");
    expect(normalizeMessage("open /Users/An de.Vries build.out Read")).toBe("open ~ build.out");
    expect(normalizeMessage("open /Users/An de.Vries app.js.map bin.ali")).toBe("open ~ app.js.map");
    expect(normalizeMessage("open /Users/An de.Vries app.js.map de.Vries")).toBe("open ~ app.js.map");
    expect(normalizeMessage("open /Users/An de.Vries app.js.map bin Ali")).toBe("open ~ app.js.map");
    expect(normalizeMessage("open /Users/An de.Vries app.js.map de la Cruz")).toBe("open ~ app.js.map");
    expect(normalizeMessage("failed at /Users/John Read app.mdx de.Vries")).toBe("failed at ~ app.mdx");
    expect(normalizeMessage("failed at /Users/An de.Vries o.bin")).toBe("failed at ~ o.bin");
    expect(normalizeMessage("failed at /Users/An de.Vries de.bin")).toBe("failed at ~ de.bin");
    expect(normalizeMessage("failed at /Users/An de.Vries van.bin")).toBe("failed at ~ van.bin");
    expect(normalizeMessage("failed at /Users/John Read bin.bin")).toBe("failed at ~ bin.bin");
    expect(normalizeMessage("failed at /Users/An de.Vries app.bin")).toBe("failed at ~ app.bin");
    expect(normalizeMessage("failed at /Users/An de.Vries de.Go")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/An de.Vries de.Key")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/An de.Vries de.Bat")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/An de.Vries DE.JSON")).toBe("failed at ~ DE.JSON");
    expect(normalizeMessage("failed at /Users/An de.Vries de.JSON")).toBe("failed at ~ de.JSON");
    expect(normalizeMessage("failed at /Users/John Read app.js EACCES")).toBe("failed at ~ app.js EACCES");
    expect(normalizeMessage("failed at /Users/John Read app.js main.js")).toBe("failed at ~ app.js main.js");
    expect(normalizeMessage("failed at /Users/John Read de.json app.js.map de.Vries")).toBe("failed at ~ de.json app.js.map");
    expect(normalizeMessage("failed at /Users/John Read app.js Error reading config")).toBe("failed at ~ app.js Error reading config");
    expect(normalizeMessage("failed at /Users/John Read app.js Permission Denied")).toBe("failed at ~ app.js Permission Denied");
    expect(normalizeMessage("failed at /Users/John Read app.js v1.2")).toBe("failed at ~ app.js v#.#");
    expect(normalizeMessage("failed at /Users/John Read app.js v1.2.3")).toBe("failed at ~ app.js v#.#.#");
    expect(normalizeMessage("failed at /Users/John Read app.js config.xyz")).toBe("failed at ~ app.js config.xyz");
    expect(normalizeMessage("failed at /Users/John Read app.js tsconfig.tsbuildinfo")).toBe("failed at ~ app.js tsconfig.tsbuildinfo");
    expect(normalizeMessage("failed at /Users/John Read app.js example.com")).toBe("failed at ~ app.js example.com");
    expect(normalizeMessage("failed at /Users/John Read app.js smith.jr")).toBe("failed at ~ app.js");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js.map o.brien")).toBe("failed at ~ app.js.map");
    expect(normalizeMessage("failed at /Users/An de.Vries de.Go EACCES")).toBe("failed at ~ EACCES");
    expect(normalizeMessage("failed at /Users/An de.Vries de.Go timeout")).toBe("failed at ~ timeout");
    expect(normalizeMessage("open /Users/An de.Vries de.Vries EACCES")).toBe("open ~ EACCES");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js v1.2 de.Vries")).toBe("failed at ~ app.js v#.#");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js config.xyz de.Vries")).toBe("failed at ~ app.js config.xyz");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js example.com John Smith")).toBe("failed at ~ app.js example.com");
    expect(normalizeMessage("failed at /Users/JOHN SMITH")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/An de.Vries README Smith")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read app.js la.tex")).toBe("failed at ~ app.js la.tex");
    expect(normalizeMessage("failed at /Users/John Read app.js bin.data")).toBe("failed at ~ app.js bin.data");
    expect(normalizeMessage("failed at /Users/John Read app.js de.nix")).toBe("failed at ~ app.js de.nix");
    expect(normalizeMessage("failed at /Users/John Read app.js st.tf")).toBe("failed at ~ app.js st.tf");
    expect(normalizeMessage("failed at /Users/John Read app.js la.rst")).toBe("failed at ~ app.js la.rst");
    expect(normalizeMessage("failed at /Users/An de.Vries de.Go SIGTERM")).toBe("failed at ~ SIGTERM");
    expect(normalizeMessage("failed at /Users/An de.Vries de.Go ERR_INVALID_ARG_TYPE")).toBe("failed at ~ ERR_INVALID_ARG_TYPE");
    expect(normalizeMessage("cannot read /Users/John Read config.json de.Vries.")).toBe("cannot read ~ config.json");
    expect(normalizeMessage("failed at /Users/John Read app.js de.Vries..")).toBe("failed at ~ app.js");
    expect(normalizeMessage("failed at /Users/John Read app.js de.Vries's")).toBe("failed at ~ app.js");
    expect(normalizeMessage("failed at /Users/John Read app.js de.Vries-x")).toBe("failed at ~ app.js");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js van.app.")).toBe("failed at ~ app.js");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js de.Go.")).toBe("failed at ~ app.js");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js o.brien.")).toBe("failed at ~ app.js");
    expect(normalizeMessage("failed at /Users/John Read app.js de.json.")).toBe("failed at ~ app.js de.json.");
    expect(normalizeMessage("failed at /Users/John Read app.js v1.2.")).toBe("failed at ~ app.js v#.#.");
    expect(normalizeMessage("failed at /Users/An de.Vries de.Go EACCES.")).toBe("failed at ~ EACCES.");
    expect(normalizeMessage("failed at /Users/An de.Vries de.Go main.js.")).toBe("failed at ~ main.js.");
    expect(normalizeMessage("failed at /Users/An de.Vries EMILY")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/An de.Vries ERROR Smith")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/An de.Vries SIGMUND")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/An de.Vries EIO")).toBe("failed at ~ EIO");
    expect(normalizeMessage("failed at /Users/An de.Vries EOF")).toBe("failed at ~ EOF");
    expect(normalizeMessage("failed at /Users/An de.Vries EAI_AGAIN")).toBe("failed at ~ EAI_AGAIN");
    expect(normalizeMessage("failed at /Users/An de.Vries EAI_NONAME")).toBe("failed at ~ EAI_NONAME");
    expect(normalizeMessage("failed at /Users/An de.Vries EAI_SYSTEM")).toBe("failed at ~ EAI_SYSTEM");
    expect(normalizeMessage("failed at /Users/An de.Vries EDEADLOCK")).toBe("failed at ~ EDEADLOCK");
    expect(normalizeMessage("failed at /Users/An de.Vries EAI_NOT_FINISHED")).toBe("failed at ~ EAI_NOT_FINISHED");
    expect(normalizeMessage("failed at /Users/An de.Vries EAI_MAX")).toBe("failed at ~ EAI_MAX");
    expect(normalizeMessage("failed at /Users/An de.Vries ENOKEY")).toBe("failed at ~ ENOKEY");
    expect(normalizeMessage("failed at /Users/An de.Vries SIGRTMIN")).toBe("failed at ~ SIGRTMIN");
    expect(normalizeMessage("failed at /Users/An de.Vries ABORT_ERR")).toBe("failed at ~ ABORT_ERR");
    expect(normalizeMessage("failed at /Users/An de.Vries ENOTFOUND")).toBe("failed at ~ ENOTFOUND");
    expect(normalizeMessage("failed at /Users/An de.Vries EWOULDBLOCK")).toBe("failed at ~ EWOULDBLOCK");
    expect(normalizeMessage("failed at /Users/alice app.js UNKNOWN de.Vries")).toBe("failed at ~ UNKNOWN");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js UNKNOWN de.Vries")).toBe("failed at ~ app.js UNKNOWN");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js config.xyz! de.Vries")).toBe("failed at ~ app.js config.xyz!");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js v1.2? de.Vries")).toBe("failed at ~ app.js v#.#?");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js JOHN SMITH")).toBe("failed at ~ app.js");
    expect(normalizeMessage("failed at /Users/An de.Vries app.js README Smith")).toBe("failed at ~ app.js");
    expect(normalizeMessage("failed at /Users/Mary de.Vries!")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/Mary Read?")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/John Read app.js EIO")).toBe("failed at ~ app.js EIO");
    expect(normalizeMessage("failed at /Users/alice app.js.map EACCES de.Vries")).toBe("failed at ~ EACCES");
    expect(normalizeMessage("failed at /Users/John Smith app.js EACCES de.Vries")).toBe("failed at ~ EACCES");
    expect(normalizeMessage("failed at /Users/alice app.js.map timeout de.Vries")).toBe("failed at ~ timeout");
    expect(normalizeMessage("failed at /Users/An de.Vries timeout de.Vries")).toBe("failed at ~ timeout");
    expect(normalizeMessage("failed at /Users/An de.Vries timeout de.Vries app.js")).toBe("failed at ~ timeout app.js");
    const readFileStack = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at fn (/Users/John Read app.js:1:2)" });
    expect(readFileStack.stack).toContain("fn (~ app.js:1:2)");
    expect(readFileStack.frames[0]).toContain("app.js");
    expect(normalizeMessage("open /Users/alice Write timeout")).toBe("open ~ Write timeout");
    expect(normalizeMessage("open /Users/alice Copy failed")).toBe("open ~ Copy failed");
    expect(normalizeMessage("open /Users/alice Move failed")).toBe("open ~ Move failed");
    expect(normalizeMessage("failed at /Users/john smith/Documents while loading")).toBe("failed at Documents while loading");
    expect(normalizeMessage("cannot read /Users/john smith/Documents because it is gone")).toBe("cannot read Documents because it is gone");
    expect(normalizeMessage("failed at /Users/John smith/Documents while loading")).toBe("failed at Documents while loading");
    expect(normalizeMessage("cannot read /Users/alice because lib/app.js is gone")).toBe("cannot read ~ because lib/app.js is gone");
    expect(normalizeMessage("cannot read /Users/alice because cwd=/tmp/x")).toBe("cannot read ~ because cwd=x");
    expect(normalizeMessage("failed at /Users/john Smith while loading")).toBe("failed at ~ while loading");
    expect(normalizeMessage("failed at /Users/john smith and then")).toBe("failed at ~ and then");
    expect(normalizeMessage("failed at /Users/o'brien/Documents/app.js")).toBe("failed at app.js");
    expect(normalizeMessage("cannot read /Users/o'brien because it is gone")).toBe("cannot read ~ because it is gone");
    expect(normalizeMessage("open '/Users/o'brien/Documents/app.js'")).toBe("open 'app.js'");
    expect(normalizeMessage("failed at /Users/john Do/Documents/app.js")).toBe("failed at app.js");
    expect(normalizeMessage("failed at /Users/john Read/Documents")).toBe("failed at Documents");
    expect(normalizeMessage("failed at /Users/john Do")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/john Do Smith")).toBe("failed at ~");
    expect(normalizeMessage("failed at /Users/josé garcía/Documents/app.js")).toBe("failed at app.js");
    expect(normalizeMessage("failed at /Users/josé garcía")).toBe("failed at ~");
    const unicode = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at f (/Users/josé garcía/Documents/app.js:1:2)" });
    expect(unicode.frames[0]).toBe("f@app.js");
    expect(normalizeMessage("see /var/www/Home/index.html")).toBe("see index.html");
    expect(normalizeMessage("failed /var/home/alice/app.js")).toBe("failed app.js");
    expect(normalizeMessage("open \\\\server\\share\\file.js")).toBe("open file.js");
    expect(normalizeMessage("open '/Users/a/x.js','/Users/b/y.js'")).toBe("open 'x.js','y.js'");
    const unc = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at f (\\\\server\\share\\file.js:1:2)" });
    expect(unc.stack).toContain("at f (share/file.js:1:2)");
    const built = buildRecord({ msg: "cannot open /Users/alice/My Documents/secret.txt: EACCES" }, FIXED);
    expect(built.msg).not.toContain("alice");
    expect(built.msg).not.toContain("My Documents");
    expect(built.msg).toContain("secret.txt");

    const shallow = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at f (/Users/alice/app.js:1:2)" });
    expect(shallow.stack).not.toContain("alice");
    expect(shallow.frames[0]).toBe("f@app.js");
    const exactHome = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at f (/Users/alice:1:2)" });
    expect(exactHome.stack).not.toContain("alice");
    expect(exactHome.stack).toContain("(<home>:1:2)".replace("<home>", "~"));
    const spacedLocation = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at f (/Users/John Smith:1:2)" });
    expect(spacedLocation.stack).not.toContain("Smith");
    expect(spacedLocation.frames[0]).toBe("f@~");
    const spacedLowerLocation = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at f (/Users/john Smith:1:2)" });
    expect(spacedLowerLocation.stack).not.toContain("Smith");
    expect(spacedLowerLocation.frames[0]).toBe("f@~");
    const threeWordLocation = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at f (/Users/john paul smith/app.js:1:2)" });
    expect(threeWordLocation.stack).not.toContain("smith");
    expect(threeWordLocation.stack).toContain("at f (app.js:1:2)");
    expect(threeWordLocation.frames[0]).toBe("f@app.js");
    const relativeHome = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at f (Home/index.html:1:2)" });
    expect(relativeHome.stack).toContain("at f (Home/index.html:1:2)");
    expect(relativeHome.frames[0]).toBe("f@index.html");
    const nestedHome = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at f (/var/www/Home/index.html:1:2)" });
    expect(nestedHome.stack).not.toContain("~");
    expect(nestedHome.frames[0]).toBe("f@index.html");

    const windows = normalizeError({ name: "Error", message: "x", stack: "Error: x\n    at f (C:\\Users\\Alice\\My App\\main.js:4:2)" });
    expect(windows.stack).not.toContain("Alice");

    const first = normalizeError(stackError("boom", "/Users/alice/My Documents/app/main.js", 3));
    const second = normalizeError(stackError("boom", "/Users/bob/Other Checkout/app/main.js", 91));
    expect(fingerprintOf({ error_class: "Error", frames: second.frames, source: "crash" }))
      .toBe(fingerprintOf({ error_class: "Error", frames: first.frames, source: "crash" }));
    expect(fingerprintOf({ error_class: "Error", message: "failed cwd=/Users/alice/My Documents/app.js", source: "crash" }))
      .toBe(fingerprintOf({ error_class: "Error", message: "failed cwd=/home/bob/Other/app.js", source: "crash" }));
    expect(fingerprintOf({ error_class: "Error", message: "cannot read /Users/alice because permission", source: "crash" }))
      .not.toBe(fingerprintOf({ error_class: "Error", message: "cannot read /Users/alice because missing", source: "crash" }));
    expect(fingerprintOf({ error_class: "Error", message: "failed at /Users/john Smith", source: "crash" }))
      .toBe(fingerprintOf({ error_class: "Error", message: "failed at /Users/john Brown", source: "crash" }));
  });
});

describe("the service log sink", () => {
  test("routes service, mod and crash records to their files", () => {
    const stateDir = scratch();
    const log = createLogger(stateDir, { ...FIXED, now: () => new Date("2026-02-01T00:00:00.000Z") });
    log.info("service.started", { msg: "\u001b[33mup\u001b[0m" });
    log.record({ source: "mod:collie-chat", event: "chat.opened", space: "sp1" });
    log.crash("uncaughtException", stackError("kaboom", "/srv/collie/service/main.ts", 9));

    const dir = dayLogDir(stateDir, "2026-02-01");
    expect(readdirSync(join(stateDir, "logs")).sort()).toEqual(["2026-02-01"]);
    expect(readdirSync(dir).sort()).toEqual(["crashes.jsonl", "mod-collie-chat.jsonl", "service.jsonl"]);
    const service = lines(readFileSync(join(dir, "service.jsonl"), "utf8"));
    expect(service[0]).toMatchObject({ source: "service", event: "service.started", level: "info", msg: "up" });
    const mod = lines(readFileSync(join(dir, "mod-collie-chat.jsonl"), "utf8"));
    expect(mod[0]).toMatchObject({ source: "mod:collie-chat", event: "chat.opened", space: "sp1", os: "linux", surface: "service" });
    const crash = lines(readFileSync(join(dir, "crashes.jsonl"), "utf8"));
    expect(crash[0]).toMatchObject({ source: "crash", event: "uncaughtException", level: "error", error_class: "Error" });
    expect(crash[0].stack).not.toContain("/srv/collie");
    expect(readRecords(stateDir)).toHaveLength(3);
  });

  test("incoming spool files merge into the sink", () => {
    const stateDir = scratch();
    const file = writeIncoming(stateDir, { source: "mod:collie-files", event: "files.open", msg: "\u001b[32mopen\u001b[0m" });
    expect(existsSync(file)).toBe(true);
    expect(readdirSync(join(stateDir, "logs", "incoming"))).toEqual([file.split("/").pop()]);
    const dir = join(stateDir, "logs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mod-collie-files.jsonl"), "{\"ts\":\"2026-01-01T00:00:00.000Z\",\"event\":\"files.start\",\"source\":\"mod:collie-files\"}\n");

    expect(mergeIncoming(stateDir)).toBe(1);
    expect(readdirSync(join(stateDir, "logs", "incoming"))).toEqual([]);
    const records = readRecords(stateDir);
    expect(records.map((record) => record.event)).toEqual(["files.start", "files.open"]);
    expect(records[1].msg).toBe("open");
  });

  test("an unreadable spool file stays in incoming instead of being deleted", () => {
    const stateDir = scratch();
    const dir = join(stateDir, "logs", "incoming");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "broken.json"), "{not json");
    writeIncoming(stateDir, { source: "mod:collie-files", event: "files.open" });
    expect(mergeIncoming(stateDir)).toBe(1);
    expect(readdirSync(dir)).toEqual(["broken.json"]);
  });

  test("a file over the size cap rotates and rotated records stay readable", () => {
    const stateDir = scratch();
    const log = createLogger(stateDir, FIXED);
    for (let index = 0; index < 6; index += 1) log.info(`event.${index}`, { msg: "x".repeat(80) });
    const day = logDateKey();
    expect(rotateLogs(stateDir, 120)).toEqual([`${day}/service.jsonl`]);
    expect(existsSync(join(dayLogDir(stateDir, day), "service.jsonl.1"))).toBe(true);
    const records = readRecords(stateDir);
    expect(records.map((record) => record.event)).toEqual(["event.0", "event.1", "event.2", "event.3", "event.4", "event.5"]);
    expect(readRecords(stateDir, { since: Date.parse("2100-01-01T00:00:00Z") })).toEqual([]);
  });

  test("crash groups dedupe by fingerprint and report count, first_seen and last_seen", () => {
    const stateDir = scratch();
    const at = (iso: string) => createLogger(stateDir, { ...FIXED, now: () => new Date(iso) });
    at("2026-03-01T10:00:00.000Z").crash("unhandledRejection", stackError("boom 1", "/a/worker.js", 10));
    at("2026-03-01T10:05:00.000Z").crash("unhandledRejection", stackError("boom 2", "/b/worker.js", 20));
    at("2026-03-01T10:02:00.000Z").crash("unhandledRejection", new RangeError("other 7"));
    at("2026-03-01T10:03:00.000Z").info("tick.ok");

    const groups = crashGroups(readRecords(stateDir));
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      count: 2, first_seen: "2026-03-01T10:00:00.000Z", last_seen: "2026-03-01T10:05:00.000Z",
      error_class: "Error", component: "service",
    });
    expect(groups[1]).toMatchObject({ count: 1, error_class: "RangeError" });
    expect(groups[1].first_seen).toBe("2026-03-01T10:02:00.000Z");
  });

  test("crash groups compare first_seen and last_seen by instant, not by string order", () => {
    const record = (ts: string) => ({
      ts, level: "error", event: "boom", fingerprint: "abcdef0123456789", source: "crash", error_class: "Error", msg: "x",
    });
    const groups = crashGroups([
      record("2026-01-01T10:00:00+08:00"),
      record("2026-01-01T03:00:00Z"),
      record("2026-01-01T04:00:00+08:00"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ count: 3, first_seen: "2026-01-01T04:00:00+08:00", last_seen: "2026-01-01T03:00:00Z" });
  });

  test("uncaughtException and unhandledRejection become crash records", () => {
    const stateDir = scratch();
    const handlers: Record<string, (...args: any[]) => void> = {};
    const proc = {
      exited: null as number | null,
      on(event: string, listener: (...args: any[]) => void) { handlers[event] = listener; },
      off(event: string) { delete handlers[event]; },
      exit(code: number) { proc.exited = code; },
    };
    const log = createLogger(stateDir, { ...FIXED, now: () => new Date("2026-04-01T00:00:00.000Z") });
    const dispose = installCrashHandlers(log, { proc, exitOnCrash: true });
    handlers.uncaughtException(stackError("uncaught 42", "/a/main.ts", 4, "uncaughtFn"));
    expect(proc.exited).toBe(1);
    handlers.unhandledRejection(stackError("rejected 43", "/b/main.ts", 8, "rejectedFn"));
    expect(proc.exited).toBe(1);
    handlers.unhandledRejection(stackError("rejected 44", "/c/main.ts", 12, "rejectedFn"));
    dispose();
    expect(Object.keys(handlers)).toEqual([]);

    const crashes = readRecords(stateDir);
    expect(crashes.map((record) => record.event)).toEqual(["uncaughtException", "unhandledRejection", "unhandledRejection"]);
    expect(crashes[0]).toMatchObject({ source: "crash", level: "fatal", error_class: "Error" });
    const groups = crashGroups(crashes);
    expect(groups.find((group) => group.event === "unhandledRejection")?.count).toBe(2);
  });
});

describe("CollieService log integration", () => {
  test("writeLog normalizes and appends; selfCheck converts herdr-app errors into crashes", async () => {
    const stateDir = scratch();
    const service = new CollieService({
      stateDir, ruleset,
      agent: { run: async () => [] },
      runtime: {
        run: async (file, args) => {
          if (file === "herdr-app" && args[0] === "status") {
            return JSON.stringify({
              errors: [
                "mod collie-broken failed to load: cannot find module",
                { message: "render exploded 77", stack: "Error: render exploded 77\n    at render (/tmp/checkout/mods/collie-broken/main.js:12:3)" },
              ],
            });
          }
          return "{}";
        },
      },
    });
    const written = service.writeLog({ records: [
      { source: "mod:collie-chat", event: "chat.opened", space: "sp1", msg: "\u001b[31mhi\u001b[0m" },
      { event: "service.ping" },
    ] });
    expect(written).toMatchObject({ written: 2 });
    expect(written.files).toEqual([
      `${logDateKey()}/mod-collie-chat.jsonl`,
      `${logDateKey()}/service.jsonl`,
    ]);
    expect((await service.status()).logs).toBe(currentLogFile(stateDir));

    expect(await service.selfCheck()).toEqual({ errors: 2, recorded: 2 });
    expect(await service.selfCheck()).toEqual({ errors: 2, recorded: 2 });
    const crashes = readRecords(stateDir).filter((record) => record.source === "crash");
    expect(crashes).toHaveLength(4);
    expect(crashes[0]).toMatchObject({ event: "herdr-app.mod_error", component: "herdr-app", error_class: "Error" });
    expect(crashes[0].fingerprint).toMatch(/^[0-9a-f]{16}$/);
    const groups = crashGroups(crashes);
    expect(groups.map((group) => group.count).sort()).toEqual([2, 2]);
    expect(groups.every((group) => group.first_seen && group.last_seen)).toBe(true);
  });

  test("selfCheck flattens errors grouped by mod into one crash record per error", async () => {
    const stateDir = scratch();
    const service = new CollieService({
      stateDir, ruleset,
      agent: { run: async () => [] },
      runtime: {
        run: async (file, args) => {
          if (file === "herdr-app" && args[0] === "status") {
            return JSON.stringify({ errors: { "collie-broken": ["failed to load", { message: "render exploded" }] } });
          }
          return "{}";
        },
      },
    });
    expect(await service.selfCheck()).toEqual({ errors: 2, recorded: 2 });
    const crashes = readRecords(stateDir).filter((record) => record.source === "crash");
    expect(crashes).toHaveLength(2);
    expect(crashes.map((record) => String(record.msg))).toEqual(["failed to load", "render exploded"]);
  });

  test("a startup failure before the service exists is written to crashes.jsonl", async () => {
    const stateDir = scratch();
    const rulesetPath = join(stateDir, "ruleset.json");
    writeFileSync(rulesetPath, "{broken ruleset");
    const child = Bun.spawn([process.execPath, join(REPO, "service", "main.ts")], {
      env: { ...process.env, HERDR_INBOX_STATE: stateDir, HERDR_INBOX_RULESET: rulesetPath, COLLIE_API_PORT: "0" },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(code).toBe(1);
    expect(err).toBe("");
    expect(out).toBe("");
    const crashes = readRecords(stateDir).filter((record) => record.source === "crash");
    expect(crashes).toHaveLength(1);
    expect(crashes[0]).toMatchObject({ event: "startup_failed", level: "fatal", error_class: "SyntaxError" });
  });

  test("the service runner turns raw child stderr/stdout into the unified sink", async () => {
    const stateDir = scratch();
    const entry = join(scratch(), "entry.js");
    writeFileSync(entry, 'process.stdout.write("boot out\\n"); process.stderr.write("boot err\\n"); process.exit(2);\n');
    const child = Bun.spawn([process.execPath, join(REPO, "service", "runner.ts")], {
      env: { ...process.env, HERDR_INBOX_STATE: stateDir, COLLIE_SERVICE_ENTRY: entry },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toBe("");
    const records = readRecords(stateDir);
    expect(records.find((record) => record.event === "service.raw_stdout")?.msg).toBe("boot out");
    expect(records.find((record) => record.event === "service.raw_stderr")?.msg).toBe("boot err");
    expect(records.find((record) => record.event === "service.exited")?.level).toBe("fatal");
  });

  test("the service tick merges incoming files and rotates over the cap", async () => {
    const stateDir = scratch();
    const service = new CollieService({
      stateDir, ruleset, log: { maxBytes: 200 },
      agent: { run: async () => [] },
      runtime: { run: async () => "{}" },
    });
    mkdirSync(join(stateDir, "logs"), { recursive: true });
    const ts = new Date().toISOString();
    const day = logDateKey(ts);
    writeFileSync(join(stateDir, "logs", "service.jsonl"), `${JSON.stringify({ ts, level: "info", event: "old", source: "service", msg: "y".repeat(300) })}\n`);
    writeIncoming(stateDir, { source: "mod:collie-files", event: "files.open", version: "1.2.3" });

    await service.tickTasks();

    expect(existsSync(join(dayLogDir(stateDir, day), "service.jsonl.1"))).toBe(true);
    expect(existsSync(join(stateDir, "logs", "service.jsonl"))).toBe(false);
    expect(readdirSync(join(stateDir, "logs", "incoming"))).toEqual([]);
    expect(readRecords(stateDir).some((record) => record.source === "mod:collie-files" && record.event === "files.open")).toBe(true);
  });

  test("UTC+8 day boundaries, retention and total cap", () => {
    const stateDir = scratch();
    const before = createLogger(stateDir, { ...FIXED, now: () => new Date("2026-01-01T15:59:59.999Z") });
    before.info("late.local.day");
    const after = createLogger(stateDir, { ...FIXED, now: () => new Date("2026-01-01T16:00:00.000Z") });
    after.info("next.local.day");
    expect(existsSync(join(dayLogDir(stateDir, "2026-01-01"), "service.jsonl"))).toBe(true);
    expect(existsSync(join(dayLogDir(stateDir, "2026-01-02"), "service.jsonl"))).toBe(true);

    mkdirSync(dayLogDir(stateDir, "2026-01-10"), { recursive: true });
    writeFileSync(join(dayLogDir(stateDir, "2026-01-10"), "service.jsonl"), "x".repeat(200));
    expect(pruneLogs(stateDir, { now: Date.parse("2026-01-30T00:00:00.000Z"), keepDays: 14, totalBytes: 100 }))
      .toContain("2026-01-02");
    expect(existsSync(dayLogDir(stateDir, "2026-01-30"))).toBe(false);
    expect(existsSync(dayLogDir(stateDir, "2026-01-17"))).toBe(false);
    expect(existsSync(dayLogDir(stateDir, "2026-01-10"))).toBe(false);
  });

  test("migrates legacy flat jsonl, service.log and settings-page.log", () => {
    const stateDir = scratch();
    const logs = join(stateDir, "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "service.jsonl"), `${JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", level: "info", event: "legacy.flat", source: "service" })}\n`);
    writeFileSync(join(stateDir, "service.log"), "old raw stderr\n");
    writeFileSync(join(stateDir, "settings-page.log"), "legacy\n");
    const result = migrateLegacyLogs(stateDir);
    expect(result.removed).toEqual(["service.jsonl", "service.log", "settings-page.log"]);
    expect(existsSync(join(stateDir, "service.log"))).toBe(false);
    expect(existsSync(join(stateDir, "settings-page.log"))).toBe(false);
    expect(readRecords(stateDir).map((record) => record.event)).toContain("legacy.flat");
    expect(readRecords(stateDir).map((record) => record.event)).toContain("service.legacy_stdout");
  });
});

describe("collie log", () => {
  test("write --json falls back to incoming when the service is down", async () => {
    const base = scratch();
    const stateDir = join(base, ".local", "state", "collie");
    mkdirSync(stateDir, { recursive: true });
    const result = await cli(["log", "write", "--json", JSON.stringify({ source: "mod:collie-files", event: "files.open", msg: "\u001b[31mopen\u001b[0m" })], {
      HOME: base,
    });
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    const written = JSON.parse(result.out);
    expect(written).toMatchObject({ written: 1, destination: "incoming" });
    const incoming = readdirSync(join(stateDir, "logs", "incoming"));
    expect(incoming).toHaveLength(1);
    const record = lines(readFileSync(join(stateDir, "logs", "incoming", incoming[0]), "utf8"))[0];
    expect(record).toMatchObject({ source: "mod:collie-files", event: "files.open", msg: "open" });
    expect(record.ts && record.level === "info" && record.fingerprint && record.version && record.pid).toBeTruthy();
    // Unmerged spool records are still visible to `collie log` while the service is down.
    const read = await cli(["log", "--since", "15m", "--json"], { HOME: base });
    expect(read.code).toBe(0);
    expect(lines(read.out).map((item) => item.event)).toEqual(["files.open"]);
  });

  test("the CLI fallback normalizes spaced paths like core/log.js and honors HERDR_INBOX_STATE", async () => {
    const base = scratch();
    const stateDir = join(base, "from-service");
    mkdirSync(stateDir, { recursive: true });
    const stack = "Error: failed cwd=/Users/alice/proj\n    at runTask (/Users/alice/My Documents/app/main.js:10:13)\n    at /Users/alice:2:1";
    const result = await cli(["log", "write", "--json", JSON.stringify({
      source: "crash", event: "unhandledRejection", level: "error", error_class: "Error", stack, msg: "failed open(/Users/alice/My Documents/app.js)",
    })], { HOME: join(base, "empty-home"), HERDR_INBOX_STATE: stateDir });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ written: 1, destination: "incoming" });
    const incoming = readdirSync(join(stateDir, "logs", "incoming"));
    const record = lines(readFileSync(join(stateDir, "logs", "incoming", incoming[0]), "utf8"))[0];
    expect(record.stack).not.toContain("alice");
    expect(record.stack).not.toContain("/Users");
    expect(record.stack).toContain("cwd=proj");
    expect(record.stack).toContain("at ~:2:1");
    const expected = buildRecord({
      source: "crash", event: "unhandledRejection", level: "error", error_class: "Error", stack, msg: "failed open(/Users/alice/My Documents/app.js)",
    }, { version: "unknown", pid: null, os: null, surface: "cli" });
    expect(record.fingerprint).toBe(expected.fingerprint);
    expect(record.stack).toBe(expected.stack);

    const read = await cli(["log", "--since", "15m", "--json"], { HOME: join(base, "empty-home"), HERDR_INBOX_STATE: stateDir });
    expect(read.code).toBe(0);
    expect(lines(read.out).map((item) => item.event)).toEqual(["unhandledRejection"]);
  });

  test("write --json/jsonl, read --since, --crashes and --pretty against a running service", async () => {
    const base = scratch();
    const stateDir = join(base, ".local", "state", "collie");
    mkdirSync(stateDir, { recursive: true });
    const service = new CollieService({ stateDir, ruleset, agent: { run: async () => [] }, runtime: { run: async () => "{}" } });
    const { base: apiUrl, server } = await serveApi(service);
    try {
      const env = { HOME: base, COLLIE_API_URL: apiUrl };
      const first = await cli(["log", "write", "--json", JSON.stringify({ source: "mod:collie-chat", event: "chat.opened", msg: "hello" })], env);
      expect(first.code).toBe(0);
      expect(JSON.parse(first.out)).toMatchObject({ written: 1, destination: "service" });

      const jsonl = join(base, "records.jsonl");
      writeFileSync(jsonl, [
        JSON.stringify({ source: "service", event: "service.ping", level: "info" }),
        JSON.stringify({ source: "crash", error_class: "TypeError", stack: "TypeError: bad 12\n    at run (/a/app.js:4:2)", event: "unhandledRejection", level: "error" }),
        JSON.stringify({ source: "crash", error_class: "TypeError", stack: "TypeError: bad 99\n    at run (/b/app.js:44:2)", event: "unhandledRejection", level: "error" }),
      ].join("\n") + "\n");
      const batch = await cli(["log", "write", "--jsonl", jsonl], env);
      expect(batch.code).toBe(0);
      expect(JSON.parse(batch.out)).toMatchObject({ written: 3, destination: "service" });

      // A record older than the window belongs in the sink but not in `--since 15m`.
      appendRecord(stateDir, buildRecord({ event: "service.old", level: "info", ts: "2020-01-01T00:00:00.000Z" }, FIXED));

      const read = await cli(["log", "--since", "15m", "--json"], env);
      expect(read.code).toBe(0);
      expect(read.err).toBe("");
      const records = lines(read.out);
      expect(records.some((record) => record.event === "service.old")).toBe(false);
      expect(records.some((record) => record.source === "mod:collie-chat" && record.event === "chat.opened")).toBe(true);
      expect(records.some((record) => record.source === "crash" && record.event === "unhandledRejection")).toBe(true);
      expect(records.every((record) => record.ts && record.fingerprint && record.source && record.version !== undefined && record.pid !== undefined)).toBe(true);

      const crashes = await cli(["log", "--crashes", "--since", "15m", "--json"], env);
      expect(crashes.code).toBe(0);
      const groups = lines(crashes.out);
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ count: 2, error_class: "TypeError" });
      expect(Number.isFinite(Date.parse(groups[0].first_seen)) && Date.parse(groups[0].first_seen) <= Date.parse(groups[0].last_seen)).toBe(true);
      expect(groups[0].first_seen).not.toBe("2020-01-01T00:00:00.000Z");

      const pretty = await cli(["log", "--crashes", "--since", "15m", "--pretty"], env);
      expect(pretty.code).toBe(0);
      expect(pretty.out).toContain("x2");
      expect(pretty.out).toContain("TypeError");
      expect(pretty.out).not.toContain("\u001b[");
    } finally {
      server.close();
    }
  });

  test("filters, limits and crash stacks make collie log usable by agents", async () => {
    const base = scratch();
    const stateDir = join(base, ".local", "state", "collie");
    mkdirSync(join(stateDir, "logs"), { recursive: true });
    const now = Date.now();
    const row = (minutesAgo: number, fields: Record<string, any>) => JSON.stringify({
      ts: new Date(now - minutesAgo * 60_000).toISOString(), version: "1.2.3", pid: 1, os: "darwin", surface: "service", ...fields,
    });
    writeFileSync(join(stateDir, "logs", "service.jsonl"), [
      row(5, { level: "info", source: "service", component: "service", event: "service.ready", msg: "ready", space: "s1" }),
      row(4, { level: "warn", source: "mod:collie-chat", component: "mod:collie-chat", event: "chat.warn", msg: "slow render", task_ref: "COLL-42", space: "s1" }),
      row(3, { level: "error", source: "mod:collie-chat", component: "mod:collie-chat", event: "chat.failed", msg: "render failed", task_ref: "COLL-42", space: "s1", fingerprint: "fp1", error_class: "Error", stack: "Error: render failed\n    at run (a.js:1:1)" }),
      row(2, { level: "error", source: "crash", component: "mod:collie-chat", event: "draw", msg: "boom", task_ref: "COLL-42", space: "s1", fingerprint: "fp1", error_class: "TypeError", stack: "TypeError: boom\n    at draw (main.js:2:2)" }),
      row(1, { level: "error", source: "crash", component: "mod:collie-chat", event: "draw", msg: "boom again", task_ref: "COLL-42", space: "s1", fingerprint: "fp1", error_class: "TypeError", stack: "TypeError: boom2\n    at draw2 (main.js:3:3)" }),
    ].join("\n") + "\n");
    const env = { HOME: base };

    const mod = await cli(["log", "--since", "15m", "--mod", "collie-chat", "--json"], env);
    expect(mod.code).toBe(0);
    expect(lines(mod.out).map((item) => item.event)).toEqual(["chat.warn", "chat.failed", "draw", "draw"]);

    const limited = await cli(["log", "--since", "15m", "--component", "mod:collie-chat", "--level", "warn,error", "--limit", "2", "--json"], env);
    expect(limited.code).toBe(0);
    expect(lines(limited.out).map((item) => item.event)).toEqual(["draw", "draw"]);

    const task = await cli(["log", "--since", "15m", "--task", "COLL-42", "--grep", "RENDER FAILED", "--json"], env);
    expect(task.code).toBe(0);
    expect(lines(task.out).map((item) => item.event)).toEqual(["chat.failed"]);

    const exact = await cli(["log", "--since", "15m", "--source", "service", "--event", "service.ready", "--space", "s1", "--json"], env);
    expect(exact.code).toBe(0);
    expect(lines(exact.out).map((item) => item.event)).toEqual(["service.ready"]);

    const crashes = await cli(["log", "--since", "15m", "--crashes", "--limit", "1", "--json"], env);
    expect(crashes.code).toBe(0);
    const groups = lines(crashes.out);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ count: 3, error_class: "TypeError" });
    expect(groups[0].stack).toContain("draw2");
    const pretty = await cli(["log", "--since", "15m", "--crashes", "--pretty"], env);
    expect(pretty.out).toContain("draw2");

    const bad = await cli(["log", "--limit", "0"], env);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("--limit takes a positive number");
  });

  test("collie log --crashes orders offset timestamps by instant", async () => {
    const base = scratch();
    const stateDir = join(base, ".local", "state", "collie");
    mkdirSync(join(stateDir, "logs"), { recursive: true });
    const row = (ts: string) => JSON.stringify({
      ts, level: "error", event: "boom", fingerprint: "abcdef0123456789", source: "crash", error_class: "Error", msg: "x",
    });
    writeFileSync(join(stateDir, "logs", "crashes.jsonl"), [
      row("2026-01-01T10:00:00+08:00"), row("2026-01-01T03:00:00Z"), row("2026-01-01T04:00:00+08:00"),
    ].join("\n") + "\n");
    const result = await cli(["log", "--crashes", "--since", "2020-01-01", "--json"], { HOME: base });
    expect(result.code).toBe(0);
    const groups = lines(result.out);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ count: 3, first_seen: "2026-01-01T04:00:00+08:00", last_seen: "2026-01-01T03:00:00Z" });
  });

  test("the no-core CLI fallback mirrors core/log.js for error objects, string errors, numeric ts and paths", async () => {
    const base = scratch();
    const standalone = join(base, "standalone");
    mkdirSync(join(standalone, "bin"), { recursive: true });
    const script = join(standalone, "bin", "collie");
    copyFileSync(CLI, script);
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });
    const env = { HOME: join(base, "empty-home"), HERDR_INBOX_STATE: stateDir };
    const inputs = [
      {
        source: "crash", event: "first",
        error: { name: "TypeError", message: "boom 123 /Users/John Smith", stack: "TypeError: boom 123\n    at run (/Users/alice/My Documents/app.js:10:13)" },
      },
      { source: "crash", event: "second", error: "TypeError: boom", msg: "failed open('/Users/a/x.js','/Users/b/y.js')" },
      { source: "service", event: "third", ts: 1767225600000, msg: "open \\\\server\\share\\file.js" },
      { source: "  crash  ", event: "", stack: "\n  TypeError: boom\n    at run (/Users/alice/app.js:1:2)" },
      { source: "crash", event: "sixth", error_class: "  RangeError  ", error_message: "bad 123 /Users/alice/My Documents/x.js" },
      { source: "service", event: "seventh", error: null, msg: "after null" },
      { source: "service", event: "eighth", msg: "" },
      {
        source: "crash", event: "ninth",
        error: { name: "Error", message: "failed at /Users/john Smith", stack: "Error: x\n    at f (/Users/john paul smith/app.js:1:2)" },
        msg: "open /Users/alice to/from the file",
      },
      { source: "service", event: "tenth", msg: "failed at /Users/john smith/Documents while loading" },
      { source: "service", event: "eleventh", msg: "cannot read /Users/alice because lib/app.js is gone; cwd=/tmp/x" },
      {
        source: "crash", event: "twelfth",
        error: { name: "Error", message: "failed at /Users/john smith and then", stack: "Error: failed at /Users/john smith and then\n    at f (/Users/john smith/Documents/app.js:1:2)" },
      },
      { source: "service", event: "thirteenth", msg: "open '/Users/o'brien/Documents/app.js'" },
      { source: "service", event: "fourteenth", msg: "failed at /Users/john Do/Documents/app.js" },
      { source: "service", event: "fifteenth", msg: "failed at /Users/josé garcía/Documents/app.js" },
      { source: "service", event: "sixteenth", msg: "cannot read /Users/alice Error reading config" },
      { source: "service", event: "seventeenth", msg: "open /Users/alice to/from foo/bar.js" },
      { source: "service", event: "eighteenth", msg: "open /Users/alice Read: timeout" },
      { source: "service", event: "nineteenth", msg: "open /Users/alice Write timeout" },
      { source: "service", event: "twentieth", msg: "ENOENT: no such file or directory, open '/Users/John Read'" },
      { source: "service", event: "twenty-first", msg: "failed to open /Users/John Read for reading" },
      { source: "service", event: "twenty-second", msg: "failed to open /Users/John Read Invalid argument" },
      { source: "service", event: "twenty-third", msg: "failed at /Users/John Read van der Berg/app.js" },
      { source: "service", event: "twenty-fourth", msg: "failed at /Users/John Read de la Cruz" },
      { source: "service", event: "twenty-fifth", msg: "failed at /Users/John Do smith" },
      { source: "service", event: "twenty-sixth", msg: "failed at /Users/An de Vries" },
      { source: "service", event: "twenty-seventh", msg: "failed at /Users/John Read bin Ali" },
      { source: "service", event: "twenty-eighth", msg: "open /Users/John Read timeout" },
      { source: "service", event: "twenty-ninth", msg: "failed at /Users/John Read app.js" },
      { source: "service", event: "thirtieth", msg: "failed at /Users/An Timeout app.js" },
      { source: "service", event: "thirty-first", msg: "failed at /Users/John Read main.js" },
      { source: "service", event: "thirty-second", msg: "failed at /Users/John Read App.js" },
      { source: "service", event: "thirty-third", msg: "failed at /Users/An de.Vries" },
      { source: "service", event: "thirty-fourth", msg: "failed at /Users/John Read o.brien" },
      { source: "service", event: "thirty-fifth", msg: "failed at /Users/John Read van.app" },
      { source: "service", event: "thirty-sixth", msg: "failed at /Users/John Read app.vue" },
      { source: "service", event: "thirty-seventh", msg: "failed at /Users/John Read app.app" },
      { source: "service", event: "thirty-eighth", msg: "open /Users/An de.Vries app.js" },
      { source: "service", event: "thirty-ninth", msg: "failed at /Users/John Read app.js.map" },
      { source: "service", event: "fortieth", msg: "failed at /Users/John Read server.pid" },
      { source: "service", event: "forty-first", msg: "failed at /Users/John Read de.json" },
      { source: "service", event: "forty-second", msg: "open /Users/An de.Vries van.app" },
      { source: "service", event: "forty-third", msg: "failed at /Users/John Read bin.app" },
      { source: "service", event: "forty-fourth", msg: "open /Users/An de.Vries server.pid John Smith" },
      { source: "service", event: "forty-fifth", msg: "open /Users/An de.Vries app.js.map bin.ali" },
      { source: "service", event: "forty-sixth", msg: "failed at /Users/An de.Vries o.bin" },
      { source: "service", event: "forty-seventh", msg: "failed at /Users/An de.Vries de.Go" },
      { source: "service", event: "forty-eighth", msg: "failed at /Users/John Read DE.JSON" },
      { source: "service", event: "forty-ninth", msg: "failed at /Users/An de.Vries build.out Read" },
      { source: "service", event: "fiftieth", msg: "failed at /Users/John Read app.js v1.2 config.xyz" },
      { source: "service", event: "fifty-first", msg: "failed at /Users/An de.Vries app.js la.tex de.Vries" },
      { source: "service", event: "fifty-second", msg: "cannot read /Users/John Read config.json de.Vries." },
      { source: "service", event: "fifty-third", msg: "failed at /Users/Mary de.Vries!" },
      { source: "service", event: "fifty-fourth", msg: "failed at /Users/An de.Vries EAI_AGAIN" },
      { source: "service", event: "fifty-fifth", msg: "failed at /Users/alice app.js.map EACCES de.Vries" },
      { source: "service", event: "fifty-sixth", msg: "failed at /Users/alice app.js UNKNOWN de.Vries" },
      { source: "service", event: "fifty-seventh", msg: "failed at /Users/An de.Vries ENOTFOUND de.Vries" },
    ];
    const result = await cli(["log", "write", "--json", JSON.stringify(inputs)], env, standalone, script);
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    const incoming = join(stateDir, "logs", "incoming");
    const written = readdirSync(incoming).sort().map((name) => lines(readFileSync(join(incoming, name), "utf8"))[0]);
    const byEvent = new Map(written.map((record) => [record.event, record]));
    for (const input of inputs) {
      const probe = buildRecord(input, { source: input.source, surface: "cli", version: "unknown", pid: null, os: process.platform });
      const record = byEvent.get(probe.event);
      expect(record).toBeTruthy();
      const expected = buildRecord(input, { source: input.source, surface: "cli", version: record.version, pid: record.pid, os: process.platform });
      expect(record.event).toBe(expected.event);
      expect(record.source).toBe(expected.source);
      expect(record.component).toBe(expected.component);
      expect(record.version).toBe(expected.version);
      expect(record.error_class).toBe(expected.error_class);
      expect(record.stack).toBe(expected.stack);
      expect(record.msg).toBe(expected.msg);
      expect(record.fingerprint).toBe(expected.fingerprint);
      if ("ts" in input) expect(record.ts).toBe(expected.ts);
    }
    expect(byEvent.get("first").error_class).toBe("TypeError");
    expect(byEvent.get("first").msg).toBe("boom 123 ~");
    expect(byEvent.get("second").error_class).toBe("TypeError");
    expect(byEvent.get("second").msg).toBe("failed open('x.js','y.js')");
    expect(byEvent.get("third").msg).toBe("open file.js");
    expect(byEvent.get("third").ts).toBe("2026-01-01T00:00:00.000Z");
    expect(byEvent.get("error")).toMatchObject({ source: "crash", error_class: "TypeError", component: "cli" });
    expect(byEvent.get("sixth")).toMatchObject({ error_class: "RangeError", msg: "bad 123 x.js" });
    expect(byEvent.get("seventh")).toMatchObject({ error_class: "Error", stack: "Error", msg: "after null" });
    expect(byEvent.get("eighth").msg).toBeUndefined();
    expect(byEvent.get("tenth").msg).toBe("failed at Documents while loading");
    expect(byEvent.get("eleventh").msg).toBe("cannot read ~ because lib/app.js is gone; cwd=x");
    expect(byEvent.get("twelfth").msg).toBe("failed at ~ and then");
    expect(byEvent.get("twelfth").stack).toContain("at f (Documents/app.js:1:2)");
    expect(byEvent.get("thirteenth").msg).toBe("open 'app.js'");
    expect(byEvent.get("fourteenth").msg).toBe("failed at app.js");
    expect(byEvent.get("fifteenth").msg).toBe("failed at app.js");
    expect(byEvent.get("sixteenth").msg).toBe("cannot read ~ Error reading config");
    expect(byEvent.get("seventeenth").msg).toBe("open ~ to/from foo/bar.js");
    expect(byEvent.get("eighteenth").msg).toBe("open ~ Read: timeout");
    expect(byEvent.get("nineteenth").msg).toBe("open ~ Write timeout");
    expect(byEvent.get("twentieth").msg).toBe("ENOENT: no such file or directory, open '~'");
    expect(byEvent.get("twenty-first").msg).toBe("failed to open ~ for reading");
    expect(byEvent.get("twenty-second").msg).toBe("failed to open ~ Invalid argument");
    expect(byEvent.get("twenty-third").msg).toBe("failed at app.js");
    expect(byEvent.get("twenty-fourth").msg).toBe("failed at ~");
    expect(byEvent.get("twenty-fifth").msg).toBe("failed at ~");
    expect(byEvent.get("twenty-sixth").msg).toBe("failed at ~");
    expect(byEvent.get("twenty-seventh").msg).toBe("failed at ~");
    expect(byEvent.get("twenty-eighth").msg).toBe("open ~ timeout");
    expect(byEvent.get("twenty-ninth").msg).toBe("failed at ~ app.js");
    expect(byEvent.get("thirtieth").msg).toBe("failed at ~");
    expect(byEvent.get("thirty-first").msg).toBe("failed at ~ main.js");
    expect(byEvent.get("thirty-second").msg).toBe("failed at ~ App.js");
    expect(byEvent.get("thirty-third").msg).toBe("failed at ~");
    expect(byEvent.get("thirty-fourth").msg).toBe("failed at ~");
    expect(byEvent.get("thirty-fifth").msg).toBe("failed at ~");
    expect(byEvent.get("thirty-sixth").msg).toBe("failed at ~ app.vue");
    expect(byEvent.get("thirty-seventh").msg).toBe("failed at ~ app.app");
    expect(byEvent.get("thirty-eighth").msg).toBe("open ~ app.js");
    expect(byEvent.get("thirty-ninth").msg).toBe("failed at ~ app.js.map");
    expect(byEvent.get("fortieth").msg).toBe("failed at ~ server.pid");
    expect(byEvent.get("forty-first").msg).toBe("failed at ~ de.json");
    expect(byEvent.get("forty-second").msg).toBe("open ~");
    expect(byEvent.get("forty-third").msg).toBe("failed at ~");
    expect(byEvent.get("forty-fourth").msg).toBe("open ~ server.pid");
    expect(byEvent.get("forty-fifth").msg).toBe("open ~ app.js.map");
    expect(byEvent.get("forty-sixth").msg).toBe("failed at ~ o.bin");
    expect(byEvent.get("forty-seventh").msg).toBe("failed at ~");
    expect(byEvent.get("forty-eighth").msg).toBe("failed at ~ DE.JSON");
    expect(byEvent.get("forty-ninth").msg).toBe("failed at ~ build.out");
    expect(byEvent.get("fiftieth").msg).toBe("failed at ~ app.js v1.2 config.xyz");
    expect(byEvent.get("fifty-first").msg).toBe("failed at ~ app.js la.tex");
    expect(byEvent.get("fifty-second").msg).toBe("cannot read ~ config.json");
    expect(byEvent.get("fifty-third").msg).toBe("failed at ~");
    expect(byEvent.get("fifty-fourth").msg).toBe("failed at ~ EAI_AGAIN");
    expect(byEvent.get("fifty-fifth").msg).toBe("failed at ~ EACCES");
    expect(byEvent.get("fifty-sixth").msg).toBe("failed at ~ UNKNOWN");
    expect(byEvent.get("fifty-seventh").msg).toBe("failed at ~ ENOTFOUND");
  });

  test("the service state dir ignores blank env vars, expands ~ and prefers COLLIE_STATE_DIR", () => {
    expect(resolveStateDir({ COLLIE_STATE_DIR: "", HERDR_INBOX_STATE: "/tmp/alt-state" })).toBe(resolve("/tmp/alt-state"));
    expect(resolveStateDir({ COLLIE_STATE_DIR: "~/custom-state", HERDR_INBOX_STATE: "/tmp/alt-state" }))
      .toBe(resolve(join(homedir(), "custom-state")));
    expect(resolveStateDir({})).toBe(resolve(join(homedir(), ".local", "state", "collie")));
  });
});
