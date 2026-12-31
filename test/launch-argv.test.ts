import { describe, expect, test } from "bun:test";
import {
  ASK_TIMEOUT, CLEAN_ENV, cleanEnv, inShell, LOW, lowPriority, ompAllowConfig, ownArgv, ownRules, resumeArgv, shellQuote,
} from "../kernel/launch-argv.ts";
import { ensureOmpAllow, ompConfigPath } from "../kernel/omp-allow.ts";
import { jsonText } from "../kernel/format.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The words an agent's argv carries, for an entry path as an install puts it. The recorded traces
// in test/effects/golden carry the same argv.

const ENTRY = "/home/me/.local/bin/collie";
const RULES = [
  "Bash(collie alert:*)", "Bash(collie feedback:*)", "Bash(collie task status:*)", "Bash(collie task ready:*)",
  "Bash(collie task show:*)", "Bash(collie task list:*)", "Bash(collie secret ask:*)", "Bash(collie secret run:*)",
  "Bash(collie secret list:*)", "Bash(collie log:*)",
];

describe("launch argv", () => {
  test("claude gets its own commands allowed, after its own flags", () => {
    expect(ownArgv(["claude", "--model", "sonnet"], { entry: ENTRY, browserPath: null })).toEqual([
      "claude", "--settings", `{"permissions": {"allow": ${JSON.stringify(RULES).replaceAll('","', '", "')}}}`, "--model", "sonnet",
    ]);
  });

  test("claude's own --settings keeps what it had and gains the rules", () => {
    const settings = { fastMode: false, permissions: { allow: ["Bash(ls:*)"] } };
    const argv = ownArgv(["claude", "--settings", JSON.stringify(settings)], { entry: ENTRY, browserPath: null });
    expect(argv[2]).toBe(`{"fastMode": false, "permissions": {"allow": ["Bash(ls:*)", ${RULES.map((rule) => `"${rule}"`).join(", ")}]}}`);
  });

  test("a --settings that is neither JSON nor a readable file gets the rules in front of it", () => {
    const argv = ownArgv(["claude", "--settings", "/nowhere/settings.json"], {
      entry: ENTRY, browserPath: null, readSettings: () => { throw new Error("no file"); },
    });
    expect(argv[0]).toBe("claude");
    expect(argv[1]).toBe("--settings");
    expect(JSON.parse(argv[2]).permissions.allow).toEqual(RULES);
    expect(argv.slice(3)).toEqual(["--settings", "/nowhere/settings.json"]);
  });

  test("codex gets its permission hook, trusted for this launch only", () => {
    const argv = ownArgv(["codex", "--no-daemon"], { entry: ENTRY, browserPath: null });
    expect(argv.slice(0, 5)).toEqual(["codex", "--disable", "in_app_updates", "--disable", "daemon_updates"]);
    expect(argv[5]).toBe("-c");
    expect(argv[6]).toBe(`hooks.PermissionRequest=[{hooks=[{type="command",command="${ENTRY} _allow --command ${ENTRY}",timeout=${ASK_TIMEOUT}}]}]`);
    // The trust is a digest of this hook line alone (the identity Codex hashes): nothing else is
    // trusted by it.
    expect(argv[8]).toBe('hooks.state={"/<session-flags>/config.toml:permission_request:0:0"={trusted_hash="sha256:0b567e9336626dafe6bcd1d62bd5d51ac5822a4b09dfc83ba06df0a93b438db8"}}');
    expect(argv.at(-1)).toBe("--no-daemon");
    // A different hook is a different hash: nothing else is trusted by it.
    const other = ownArgv(["codex"], { entry: `${ENTRY}-elsewhere`, browserPath: null });
    expect(other[8]).not.toBe(argv[8]);
  });

  test("omp gets an allow overlay for Collie's own commands, and pi gets none", () => {
    const argv = ownArgv(["omp", "--model=x"], { entry: ENTRY, browserPath: null, ompConfig: "/app/data/omp-allow.yml" });
    expect(argv).toEqual(["omp", "--config=/app/data/omp-allow.yml", "--model=x"]);
    expect(ownArgv(["omp", "--config=/app/data/omp-allow.yml"], {
      entry: ENTRY, browserPath: null, ompConfig: "/app/data/omp-allow.yml",
    })).toEqual(["omp", "--config=/app/data/omp-allow.yml"]);
    expect(ownArgv(["pi", "--model", "x"], { entry: ENTRY, browserPath: null, ompConfig: "/app/data/omp-allow.yml" }))
      .toEqual(["pi", "--model", "x"]);
    expect(ompAllowConfig(null)).toContain('- match: "collie task status"');
    expect(ompAllowConfig(null)).toContain('- match: "collie task status *"');
    expect(ompAllowConfig(null)).not.toContain("collie task status*");
    expect(ompAllowConfig(null)).toContain("approval: allow");
    expect(ompAllowConfig("/Users/me/.local/bin/herdr-browser")).toContain('- match: "/Users/me/.local/bin/herdr-browser *"');
    expect(ompConfigPath({ HOME: "/home/me" })).toBe("/home/me/.config/herdr-app/data/omp-allow.yml");
    expect(ompConfigPath({ HOME: "/home/me", HERDR_APP_HOME: "/app" })).toBe("/app/data/omp-allow.yml");
  });

  test("the omp allow overlay is written once and updated when the browser changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-omp-allow-"));
    const path = join(dir, "omp-allow.yml");
    try {
      expect(ensureOmpAllow(path, null)).toBe(path);
      const first = readFileSync(path, "utf8");
      expect(first).toBe(ompAllowConfig(null));
      expect(ensureOmpAllow(path, "/Users/me/.local/bin/herdr-browser")).toBe(path);
      expect(readFileSync(path, "utf8")).toBe(ompAllowConfig("/Users/me/.local/bin/herdr-browser"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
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

  test("every copy of the clean-env line says the same thing", async () => {
    const head = "for v in $(env | sed -nE 's/^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_[A-Za-z0-9_]+)=.*/\\1/p'";
    const tail = "grep -vE '^CLAUDE_CODE_(USE|SKIP|DISABLE|ENABLE|MAX|OAUTH|CLIENT|API)_'); do unset \"$v\"; done;";
    expect(CLEAN_ENV).toBe(`${head} | ${tail}`);
    // The chat mod keeps its own copy, for the commands it builds: the two have to say the same words.
    const chat = await import("../mods/collie-chat/core/clean-env.js");
    expect(chat.CLEAN_ENV).toBe(CLEAN_ENV);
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
    expect(resumeArgv(["omp", "--model=magpie/mify/x"], "s3")).toEqual(["omp", "--model=magpie/mify/x", "--resume=s3"]);
    expect(resumeArgv(["pi", "--model", "magpie/mify/x"], "s4")).toEqual(["pi", "--model", "magpie/mify/x", "--session-id", "s4"]);
    expect(resumeArgv(["vim"], "s5")).toBeNull();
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

  test("JSON is written the way it is written", () => {
    expect(jsonText({ b: 1, a: [true, null, "x"] })).toBe('{"b": 1, "a": [true, null, "x"]}');
    expect(jsonText({ b: 1, a: 2 }, { sortKeys: true, compact: true })).toBe('{"a":2,"b":1}');
    expect(jsonText({ a: "é" })).toBe('{"a": "\\u00e9"}');
    expect(jsonText({ a: "é" }, { ascii: false })).toBe('{"a": "é"}');
    expect(jsonText("a\"b\\c\n")).toBe('"a\\"b\\\\c\\n"');
  });

  test("a shell word is quoted only when it has to be", () => {
    expect(shellQuote("plain-word_1.2")).toBe("plain-word_1.2");
    expect(shellQuote("a b")).toBe("'a b'");
    expect(shellQuote("it's")).toBe("'it'\"'\"'s'");
  });
});
