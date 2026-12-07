import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ASK_TIMEOUT, CLEAN_ENV, cleanEnv, inShell, LOW, lowPriority, ownArgv, ownRules, pyJson, resumeArgv, shellQuote,
} from "../kernel/launch-argv.ts";

// The words an agent's argv carries are compared byte for byte by the parity harness, so the
// expectations below are what the vendored command itself writes (launch.py, run with the same
// python and entry path).

const REPO = new URL("../", import.meta.url).pathname;
const PYTHON = "/opt/homebrew/opt/python@3.14/bin/python3.14";
const ENTRY = "/Users/mi/work/system-weaver/tmp/collie-74-start/vendor/herdr-task/herdr-task";
const RULES = [
  "Bash(collie alert:*)", "Bash(collie feedback:*)", "Bash(collie task status:*)", "Bash(collie task ready:*)",
  "Bash(collie task show:*)", "Bash(collie task list:*)", "Bash(collie secret ask:*)", "Bash(collie secret run:*)",
  "Bash(collie secret list:*)",
];

describe("launch argv", () => {
  test("claude gets its own commands allowed, after its own flags", () => {
    expect(ownArgv(["claude", "--model", "sonnet"], { python: PYTHON, entry: ENTRY, browserPath: null })).toEqual([
      "claude", "--settings", `{"permissions": {"allow": ${JSON.stringify(RULES).replaceAll('","', '", "')}}}`, "--model", "sonnet",
    ]);
  });

  test("claude's own --settings keeps what it had and gains the rules", () => {
    const settings = { fastMode: false, permissions: { allow: ["Bash(ls:*)"] } };
    const argv = ownArgv(["claude", "--settings", JSON.stringify(settings)], { python: PYTHON, entry: ENTRY, browserPath: null });
    expect(argv[2]).toBe(`{"fastMode": false, "permissions": {"allow": ["Bash(ls:*)", ${RULES.map((rule) => `"${rule}"`).join(", ")}]}}`);
  });

  test("a --settings that is neither JSON nor a readable file gets the rules in front of it", () => {
    const argv = ownArgv(["claude", "--settings", "/nowhere/settings.json"], {
      python: PYTHON, entry: ENTRY, browserPath: null, readSettings: () => { throw new Error("no file"); },
    });
    expect(argv[0]).toBe("claude");
    expect(argv[1]).toBe("--settings");
    expect(JSON.parse(argv[2]).permissions.allow).toEqual(RULES);
    expect(argv.slice(3)).toEqual(["--settings", "/nowhere/settings.json"]);
  });

  test("codex gets its permission hook, trusted for this launch only", () => {
    const argv = ownArgv(["codex", "--no-daemon"], { python: PYTHON, entry: ENTRY, browserPath: null });
    expect(argv.slice(0, 5)).toEqual(["codex", "--disable", "in_app_updates", "--disable", "daemon_updates"]);
    expect(argv[5]).toBe("-c");
    expect(argv[6]).toBe(`hooks.PermissionRequest=[{hooks=[{type="command",command="${PYTHON} ${ENTRY} _allow --command ${ENTRY}",timeout=${ASK_TIMEOUT}}]}]`);
    expect(argv[8]).toBe('hooks.state={"/<session-flags>/config.toml:permission_request:0:0"={trusted_hash="sha256:e8fbefa0a11a072da68137166c63c9245a7202857e0669114d0b9610c94ccec9"}}');
    expect(argv.at(-1)).toBe("--no-daemon");
    // A different hook is a different hash: nothing else is trusted by it.
    const other = ownArgv(["codex"], { python: PYTHON, entry: `${ENTRY}-elsewhere`, browserPath: null });
    expect(other[8]).not.toBe(argv[8]);
  });

  test("the browser's commands are allowed when there is a browser, by its exact path and its name", () => {
    expect(ownRules("/Users/me/.local/bin/herdr-browser").slice(-2)).toEqual([
      "Bash(/Users/me/.local/bin/herdr-browser:*)", "Bash(herdr-browser:*)",
    ]);
    // A path a shell would have to quote is not written into a rule.
    expect(ownRules("/Users/my folder/herdr-browser")).toEqual(RULES);
    expect(ownRules(null)).toEqual(RULES);
  });

  test("an agent never inherits a parent Claude Code session's markers", () => {
    expect(cleanEnv(["claude"])).toEqual(["sh", "-c", `${CLEAN_ENV} exec "$@"`, "herdr-clean", "claude"]);
    expect(CLEAN_ENV).toContain("CLAUDE_CODE_(USE|SKIP|DISABLE|ENABLE|MAX|OAUTH|CLIENT|API)_");
  });

  test("every copy of the clean-env line says the same thing", () => {
    // Python cannot import this module, so the copies are kept equal by this test: one line, in the
    // vendored command, the installer and the one-shot coordinator runtime.
    const head = "for v in $(env | sed -nE 's/^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_[A-Za-z0-9_]+)=.*/\\1/p'";
    const tail = "grep -vE '^CLAUDE_CODE_(USE|SKIP|DISABLE|ENABLE|MAX|OAUTH|CLIENT|API)_'); do unset \"$v\"; done;";
    expect(CLEAN_ENV).toBe(`${head} | ${tail}`);
    // In a Python source file the same words are written escaped, and split wherever the line ends.
    const source = [head, tail].map((part) => part.replaceAll("\\", "\\\\").replaceAll('"', '\\"'));
    for (const path of ["vendor/herdr-task/herdr_task/launch.py", "bin/collie-install", "service/coordinator_runtime.py"]) {
      const text = readFileSync(join(REPO, path), "utf8");
      for (const part of source) expect(`${path}: ${text.includes(part)}`).toBe(`${path}: true`);
    }
  });

  test("the agent runs in the person's shell, which stays when the agent exits", () => {
    expect(inShell(["claude", "a b"], "/bin/zsh", "darwin")).toEqual(["/bin/zsh", "-lic", '"$@"; exec "$0" -i', "/bin/zsh", "claude", "a b"]);
    expect(inShell(["claude"], "/bin/bash", "linux")[1]).toBe("-ic");
    expect(inShell(["claude", "a b"], "/opt/homebrew/bin/fish", "darwin"))
      .toEqual(["/opt/homebrew/bin/fish", "-lic", "claude 'a b'; exec fish -i"]);
    expect(inShell(["claude"], "/usr/bin/nu", "darwin")).toEqual(["claude"]);
  });

  test("an agent continues its session the way it does", () => {
    expect(resumeArgv(["claude", "--model", "sonnet"], "s1")).toEqual(["claude", "--model", "sonnet", "--resume", "s1"]);
    expect(resumeArgv(["codex", "--no-daemon"], "s2")).toEqual(["codex", "resume", "--no-daemon", "s2"]);
    expect(resumeArgv(["vim"], "s3")).toBeNull();
  });

  test("a worker starts low, in a scope of its own where there is one", () => {
    expect(lowPriority(["claude"], "driver-fold-1", { platform: "darwin", unitSuffix: "abc123" }))
      .toEqual(["sh", "-c", LOW, "herdr-low", "claude"]);
    expect(lowPriority(["claude"], "driver-fold-1", { enabled: false, platform: "darwin", unitSuffix: "abc123" })).toEqual(["claude"]);
    expect(lowPriority(["claude"], "driver-fold-1", { platform: "win32", unitSuffix: "abc123" })).toEqual(["claude"]);
    expect(lowPriority(["claude"], "driver-fold-1", {
      platform: "linux", scope: ["systemd-run", "--user", "--scope", "--quiet", "--collect"], memoryCap: 8, unitSuffix: "abc123",
    })).toEqual([
      "systemd-run", "--user", "--scope", "--quiet", "--collect", "--unit=herdr-driver-fold-1-abc123",
      "--property=MemoryHigh=8G", "--", "sh", "-c", LOW, "herdr-low", "claude",
    ]);
    // No cap, or a cap that is not a number: no memory property at all.
    expect(lowPriority(["claude"], "n", { platform: "linux", scope: ["systemd-run"], memoryCap: null, unitSuffix: "x" }).includes("--property=MemoryHigh=8G")).toBe(false);
  });

  test("JSON is written the way the vendored command writes it", () => {
    expect(pyJson({ b: 1, a: [true, null, "x"] })).toBe('{"b": 1, "a": [true, null, "x"]}');
    expect(pyJson({ b: 1, a: 2 }, { sortKeys: true, compact: true })).toBe('{"a":2,"b":1}');
    expect(pyJson({ a: "é" })).toBe('{"a": "\\u00e9"}');
    expect(pyJson({ a: "é" }, { ascii: false })).toBe('{"a": "é"}');
    expect(pyJson("a\"b\\c\n")).toBe('"a\\"b\\\\c\\n"');
  });

  test("a shell word is quoted only when it has to be", () => {
    expect(shellQuote("plain-word_1.2")).toBe("plain-word_1.2");
    expect(shellQuote("a b")).toBe("'a b'");
    expect(shellQuote("it's")).toBe("'it'\"'\"'s'");
  });
});
