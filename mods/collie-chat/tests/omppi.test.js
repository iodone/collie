import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KINDS, kindOf } from "../core/chat-reader.js";
import { OMP, PI, opensMenu } from "../core/slash.js";
import { sendBody } from "../core/send.js";
import { Conversation, FIND, LOG, resultText } from "../core/chat-log.js";
import { BgJobs } from "../core/bg-jobs.js";
import { cliOf } from "../core/screens.js";
import { selfName, subagentCli, argvCli } from "../core/chat-view.js";
import { argvFor, freshArgv, sessionOf } from "../core/agents.js";

const j = (off, value) => ({ off, kind: "J", data: JSON.stringify(value) });

describe("omp and pi are known chat agents", () => {
  test("KINDS and kindOf recognise both CLIs", () => {
    expect(KINDS).toMatchObject({ omp: "omp", pi: "pi" });
    expect(kindOf({ status: { app: "omp" } })).toBe("omp");
    expect(kindOf({ status: { app: "oh-my-pi" } })).toBe("omp");
    expect(kindOf({ foreground: { name: "/opt/homebrew/bin/pi" } })).toBe("pi");
    expect(cliOf({ status: { app: "omp" } })).toBe("omp");
    expect(cliOf({ foreground: { name: "pi" } })).toBe("pi");
    expect(cliOf({ status: { app: "pi-2" } })).toBeNull();
    expect(cliOf({ status: { app: "claude-code-2" } })).toBe("claude");
    expect(cliOf({ status: { app: "codex-tui" } })).toBe("codex");
    expect(cliOf({ foreground: { name: "/opt/homebrew/bin/oh-my-pi" } })).toBe("omp");
    expect(subagentCli({ foreground: { argv: ["/opt/homebrew/bin/omp"] } })).toBe("omp");
    expect(subagentCli({ foreground: { argv: ["/opt/homebrew/bin/claude", "--add-dir", "/Users/me/pi"] } })).toBe("claude");
    expect(subagentCli({ foreground: { argv: ["codex", "--model", "pi"] } })).toBe("codex");
    expect(subagentCli({ foreground: { argv: ["sh", "-c", 'exec "$@"', "herdr-clean", "omp", "--model", "x"] } })).toBe("omp");
    expect(subagentCli({ foreground: { argv: ["sh", "-c", 'exec "$@"', "herdr-clean", "claude", "--add-dir", "/x/pi"] } })).toBe("claude");
    expect(subagentCli({ foreground: { argv: ["/opt/homebrew/bin/fish", "-lic", "pi --model x"] } })).toBe("pi");
    expect(argvCli(["sh", "-c", 'exec "$@"', "herdr-clean", "codex", "--model", "pi"])).toBe("codex");
    expect(subagentCli({ labels: { "herdr.agent": "oh-my-pi" } })).toBe("omp");
    expect(subagentCli({ labels: { "herdr.agent": "claude-code" } })).toBe("claude");
    expect(selfName({ kind: "omp" })).toBe("oh-my-pi");
    expect(selfName({ kind: "pi" })).toBe("Pi");
  });

  test("slash lists and menus cover both CLIs", () => {
    expect(OMP.map(([name]) => name)).toEqual(expect.arrayContaining(["model", "thinking", "resume", "fork", "mode"]));
    expect(PI.map(([name]) => name)).toEqual(expect.arrayContaining(["settings", "model", "thinking", "session", "fork"]));
    expect(opensMenu("omp", "/model ")).toBe("model");
    expect(opensMenu("omp", "/mo ")).toBe("model");
    expect(opensMenu("pi", "/settings ")).toBe("settings");
    expect(opensMenu("pi", "/thinking ")).toBe("thinking");
    expect(opensMenu("pi", "/not-a-command ")).toBeNull();
  });

  test("a blocked send clears the dialog for omp and pi, and not for an unknown CLI", async () => {
    const blocked = JSON.stringify({ error: { kind: "blocked", message: "dialog open" } });
    const run = async (kind) => {
      const calls = [];
      let sends = 0;
      const io = {
        sleep: async () => {},
        status: () => "idle",
        hc: async (args) => {
          calls.push(args);
          if (args[0] !== "send") return { code: 0, stdout: "", stderr: "" };
          sends += 1;
          return sends === 1 ? { code: 1, stdout: "", stderr: blocked } : { code: 0, stdout: "{}", stderr: "" };
        },
      };
      return { result: await sendBody(io, "t1", kind, "hello"), calls };
    };
    for (const kind of ["omp", "pi"]) {
      const { result, calls } = await run(kind);
      expect(result.code).toBe(0);
      expect(calls[0]).toEqual(["send", "t1", "hello"]);
      expect(calls[1]).toEqual(["keys", "t1", "esc"]);
      expect(calls.at(-1)).toEqual(["send", "t1", "hello"]);
    }
    const unknown = await run("vim");
    expect(unknown.result.code).toBe(1);
    expect(unknown.calls.some(([command]) => command === "keys")).toBe(false);
  });
});

describe("omp and pi session logs", () => {
  test("a conversation reads model, effort, thinking, text, tools and their results", () => {
    const conv = new Conversation("omp");
    conv.feed([
      j(1, { type: "model_change", timestamp: "2026-12-01T10:00:00Z", provider: "magpie", modelId: "mify/x" }),
      j(2, { type: "thinking_level_change", timestamp: "2026-12-01T10:00:01Z", thinkingLevel: "high" }),
      j(3, { type: "message", timestamp: "2026-12-01T10:00:02Z", message: { role: "user", content: "hello" } }),
      j(4, { type: "message", timestamp: "2026-12-01T10:00:03Z", message: {
        role: "assistant", model: "mify/x", usage: { input: 10, output: 5 },
        content: [
          { type: "thinking", thinking: "hmm" },
          { type: "text", text: "On it." },
          { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "bun test" } },
        ],
      } }),
      { off: 5, kind: "R", data: " call_1" },
    ]);
    expect(conv.meta).toMatchObject({ model: "magpie/mify/x", effort: "high", used: 15 });
    expect(conv.items.map((item) => item.kind)).toEqual(["user", "think", "agent", "tools"]);
    expect(conv.items[0].text).toBe("hello");
    expect(conv.items[1].text).toBe("hmm");
    expect(conv.items[2].text).toBe("On it.");
    expect(conv.items[3].steps[0]).toMatchObject({ id: "call_1", kind: "run", line: "Ran bun test" });
    expect(conv.doing).toBeNull();
  });

  test("pi reads the same records and toolResult output comes back as text", () => {
    const conv = new Conversation("pi");
    conv.feed([
      j(1, { type: "message", timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: [{ type: "text", text: "run it" }] } }),
      j(2, { type: "message", timestamp: "2026-12-01T10:00:01Z", message: {
        role: "assistant", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "/repo/a.ts" } }],
      } }),
      { off: 3, kind: "R", data: " c2" },
    ]);
    expect(conv.items.map((item) => item.kind)).toEqual(["user", "tools"]);
    expect(conv.items[1].steps[0]).toMatchObject({ kind: "read", line: "Read /repo/a.ts" });
    const line = JSON.stringify({ type: "message", message: {
      role: "toolResult", toolCallId: "c2", content: [{ type: "text", text: "file body" }],
    } });
    expect(resultText(line, "c2")).toBe("file body");
    expect(resultText(line, "other")).toBeNull();
  });

  test("an injected omp/pi user line is not shown as the person's words", () => {
    const conv = new Conversation("omp");
    conv.feed([
      j(1, { type: "message", timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>" } }),
      j(2, { type: "message", timestamp: "2026-12-01T10:00:01Z", message: { role: "user", content: '<skill name="x">body</skill>\n<system-reminder>note</system-reminder>' } }),
      j(3, { type: "message", timestamp: "2026-12-01T10:00:02Z", message: { role: "user", content: "# AGENTS.md instructions\n\nbe nice" } }),
      j(4, { type: "message", timestamp: "2026-12-01T10:00:03Z", message: { role: "user", content: "real words" } }),
    ]);
    expect(conv.items.filter((item) => item.kind === "user").map((item) => item.text))
      .toEqual(["# AGENTS.md instructions\n\nbe nice", "real words"]);
  });

  test("a long omp message line still counts as a message and a toolResult is not a chat message", () => {
    const conv = new Conversation("omp");
    const long = "x".repeat(600);
    conv.feed([
      j(1, { type: "message", message: { role: "user", content: long } }),
      { off: 2, kind: "R", data: " call_1" },
    ]);
    expect(conv.items.map((item) => item.kind)).toEqual(["user"]);
  });

  test("background jobs leave omp and pi alone", async () => {
    const bg = new BgJobs();
    const conv = new Conversation("omp");
    expect(bg.due("omp", conv, 1_000_000)).toBe(false);
    expect(bg.list("omp", conv)).toEqual([]);
    expect(bg.list("pi", new Conversation("pi"))).toEqual([]);
    expect(await bg.look(async () => { throw new Error("must not run"); }, "omp", 1, conv)).toBe(false);
    expect(await bg.stop(async () => { throw new Error("must not run"); }, "pi", 1, { pid: 2, task: "t" })).toBe(false);
  });

  test("the log finder only picks an omp session written after the process started in its cwd", () => {
    const root = mkdtempSync(join(tmpdir(), "collie-find-"));
    const home = join(root, "home");
    const cwd = join(home, "repo", "collie");
    const dir = join(home, ".omp", "agent", "sessions", "-repo-collie");
    const bin = join(root, "bin");
    mkdirSync(dir, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const write = (name, cwd, age) => {
      const file = join(dir, name);
      // Real omp logs put a title line before the session header.
      writeFileSync(file, `${JSON.stringify({ type: "title", title: "a session" })}\n${JSON.stringify({ type: "session", id: name.replace(/\.jsonl$/, ""), cwd })}\n`);
      const at = new Date(Date.now() - age);
      utimesSync(file, at, at);
      return file;
    };
    const old = write("2026-12-01_0199_old.jsonl", cwd, 10_800_000);
    const wrong = write("2026-12-01_0199_wrong.jsonl", "/other", 2_000);
    const noCwd = join(dir, "2026-12-01_0199_nocwd.jsonl");
    writeFileSync(noCwd, `${JSON.stringify({ type: "title", title: "no cwd" })}\n${JSON.stringify({ type: "session", id: "nocwd" })}\n`);
    utimesSync(noCwd, new Date(Date.now() - 500), new Date(Date.now() - 500));
    const good = write("2026-12-01_0199_good.jsonl", cwd, 1_000);
    writeFileSync(join(bin, "ps"), "#!/bin/sh\ncase \"$*\" in *\"etime=\"*) echo 02:00:00 ;; esac\nexit 0\n");
    const sidecar = join(dir, "2026-12-01_0199_good", "changes.jsonl");
    mkdirSync(join(dir, "2026-12-01_0199_good"), { recursive: true });
    writeFileSync(sidecar, '{"type":"change"}\n');
    writeFileSync(join(bin, "lsof"), `#!/bin/sh\ncase "$*" in *"-d cwd"*) printf 'n%s\\n' ${JSON.stringify(cwd)} ;; *"-p 123"*) printf 'n%s\\n' ${JSON.stringify(sidecar)} ;; esac\n`);
    writeFileSync(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
    for (const name of ["ps", "lsof", "pgrep"]) chmodSync(join(bin, name), 0o755);
    const env = { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin` };
    try {
      const found = spawnSync("/bin/sh", ["-c", FIND, "sh", "omp", "123"], { env, encoding: "utf8" });
      expect(found.stdout.trim()).toBe(good);
      rmSync(good);
      const none = spawnSync("/bin/sh", ["-c", FIND, "sh", "omp", "123"], { env, encoding: "utf8" });
      expect(none.stdout.trim()).toBe("pending");
      expect(none.stdout).not.toContain(wrong);
      expect(none.stdout).not.toContain(noCwd);
      expect(none.stdout).not.toContain(old);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("LOG scopes omp/pi parsing and message counting to their own kind", () => {
    const root = mkdtempSync(join(tmpdir(), "collie-log-"));
    const write = (name, lines) => { const file = join(root, name); writeFileSync(file, `${lines.join("\n")}\n`); return file; };
    const msgs = (file, kind) => {
      const r = spawnSync("/bin/sh", ["-c", LOG, "log", "page", kind, file, "999999999999999", "200"], { encoding: "utf8" });
      const header = r.stdout.split("\n").find((line) => line.startsWith("#\t"));
      return Number(header?.split("\t")[2] ?? -1);
    };
    try {
      const codex = write("codex.jsonl", [
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] } }),
        `{"type":"response_item","payload":{"type":"function_call","name":"f","arguments":"${"x".repeat(500)}"},"extra":{"type":"message"}}`,
      ]);
      expect(msgs(codex, "codex")).toBe(1);
      const claude = write("claude.jsonl", [
        `{"isSidechain":false,"type":"user","message":{"role":"user","content":"hi"},"uuid":"u1"}`,
        `{"type":"user","isSidechain":true,"message":{"role":"user","content":"secret"},"extra":"${"x".repeat(500)}","tail":{"type":"message"}}`,
      ]);
      expect(msgs(claude, "claude")).toBe(1);
      // An unknown or empty kind keeps the old lenient reading instead of emptying the chat.
      expect(msgs(claude, "")).toBe(1);
      expect(msgs(codex, "oh-my-pi")).toBe(1);
      const omp = write("omp.jsonl", [
        JSON.stringify({ type: "message", message: { role: "user", content: "hello" } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "on it" }] } }),
        JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "out" }] } }),
      ]);
      expect(msgs(omp, "omp")).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("LOG still accepts the older mode file ... shape without a kind", () => {
    const root = mkdtempSync(join(tmpdir(), "collie-log-"));
    try {
      const file = join(root, "old.jsonl");
      writeFileSync(file, [
        JSON.stringify({ isSidechain: false, type: "user", message: { role: "user", content: "hi" }, uuid: "u1" }),
        JSON.stringify({ isSidechain: false, type: "assistant", uuid: "u2", message: { content: [{ type: "text", text: "hello" }] } }),
      ].join("\n") + "\n");
      const page = spawnSync("/bin/sh", ["-c", LOG, "log", "page", file, "999999999999999", "200"], { encoding: "utf8" });
      expect(page.status).toBe(0);
      expect(page.stdout).toMatch(/^P \d+ \d+/m);
      expect(page.stdout).toMatch(/^#\t\d+\t2$/m);
      const tail = spawnSync("/bin/sh", ["-c", LOG, "log", "tail", file, "0"], { encoding: "utf8" });
      expect(tail.stdout).toMatch(/^T \d+ 0 \d+/m);
      const results = spawnSync("/bin/sh", ["-c", LOG, "log", "results", file, "0"], { encoding: "utf8" });
      expect(results.stdout).toContain("hi");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("LOG reads the kind-first shape even when a file named like the kind is in cwd", () => {
    const root = mkdtempSync(join(tmpdir(), "collie-log-"));
    try {
      writeFileSync(join(root, "pi"), "not a log\n");
      const file = join(root, "omp.jsonl");
      writeFileSync(file, [
        JSON.stringify({ type: "message", message: { role: "user", content: "hello" } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "on it" }] } }),
      ].join("\n") + "\n");
      const r = spawnSync("/bin/sh", ["-c", LOG, "log", "page", "pi", file, "999999999999999", "200"], { cwd: root, encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/^P \d+ \d+/m);
      expect(r.stdout).toMatch(/^#\t\d+\t2$/m);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("omp and pi restart argv and session ids", () => {
  test("sessionOf takes the id from the file name suffix", () => {
    expect(sessionOf("omp", "/tmp/2026-12-01_0199_sess-omp.jsonl")).toBe("sess-omp");
    expect(sessionOf("pi", "/tmp/--repo--/2026-12-01_0199_0199-abcd-ef01.jsonl")).toBe("0199-abcd-ef01");
    expect(sessionOf("omp", "/tmp/no-suffix.jsonl")).toBeNull();
  });

  test("freshArgv drops bare resume flags without eating the next word", () => {
    expect(freshArgv("pi", ["pi", "--continue", "fix the bug"])).toEqual(["pi"]);
    expect(freshArgv("omp", ["omp", "--continue", "fix the bug"])).toEqual(["omp"]);
    expect(freshArgv("omp", ["omp", "--auto-approve", "fix the bug"])).toBeNull();
    expect(freshArgv("omp", ["omp", "--model=x", "--thinking=high", "--resume=abc"])).toEqual(["omp", "--model=x", "--thinking=high"]);
    expect(freshArgv("pi", ["pi", "--model", "sonnet", "--thinking", "high", "--session-id", "abc"])).toEqual(["pi", "--model", "sonnet", "--thinking", "high"]);
  });

  test("argvFor drops an effort the chosen CLI does not accept", () => {
    expect(argvFor({ agent: "omp", effort: "ultra" }, { agent: null, argv: [] }).argv).toEqual(["omp"]);
    expect(argvFor({ agent: "pi", effort: "auto" }, { agent: null, argv: [] }).argv).toEqual(["pi"]);
    expect(argvFor({ agent: "claude", effort: "persistent" }, { agent: null, argv: [] }).argv)
      .toEqual(["claude", "--settings", '{"fastMode":false}']);
    expect(argvFor({ agent: "codex", effort: "auto" }, { agent: null, argv: [] }).argv)
      .toEqual(["codex", "--no-daemon", "-c", 'service_tier="default"']);
  });

  test("argvFor resumes omp with --resume=<id> and pi with --session-id <id>", () => {
    const omp = argvFor(
      { agent: "omp", model: "magpie/mify", effort: "high", perm: "auto", fast: true },
      { agent: "omp", session: "0199-omp", argv: ["omp", "--resume=old", "--add-dir", "/repo"] },
    );
    expect(omp).toMatchObject({ resume: true });
    expect(omp.argv).toEqual([
      "omp", "--add-dir", "/repo", "--model=magpie/mify", "--thinking=high",
      "--service-tier=priority", "--approval-mode=write", "--resume=0199-omp",
    ]);

    const pi = argvFor(
      { agent: "pi", model: "sonnet", effort: "high" },
      { agent: "pi", session: "0199-pi", argv: ["pi", "--session-id", "old"] },
    );
    expect(pi).toMatchObject({ resume: true });
    expect(pi.argv).toEqual(["pi", "--model", "sonnet", "--thinking", "high", "--session-id", "0199-pi"]);
  });
});
