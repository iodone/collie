import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findLog, parseTemplate, restartAssistant, withoutSystemPrompt } from "../plugins/herdr/restart.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

// Restarting an agent in its tab: the screen is saved, the handoff names its log and its workers,
// the new terminal starts, and the old one is ended.
const NOW = 1_700_000_000_000;

describe("a assistant restart", () => {
  const sandbox = () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-restart-"));
    const home = join(dir, "home");
    mkdirSync(join(home, ".config", "herdr-core", "templates"), { recursive: true });
    const appHome = join(dir, "herdr-app");
    mkdirSync(appHome, { recursive: true });
    return { dir, home, appHome };
  };

  test("a template's command and body, a resumed argv and a session log are read as the vendored adapter reads them", () => {
    const { dir, home } = sandbox();
    try {
      const template = join(home, ".config", "herdr-core", "templates", "assistant.md");
      writeFileSync(template, "---\nname: assistant\ndescription: x\ncommand: exec claude --model sonnet\n---\nYou are the Assistant.\n");
      expect(parseTemplate(template)).toEqual({ command: "exec claude --model sonnet", body: "You are the Assistant.\n" });
      writeFileSync(template, "No front matter here.\n");
      expect(parseTemplate(template)).toEqual({ command: "", body: "No front matter here.\n" });
      expect(parseTemplate(join(dir, "missing.md"))).toBeNull();
      expect(withoutSystemPrompt(["claude", "--append-system-prompt", "x", "--model", "sonnet", "--system-prompt=y"]))
        .toEqual(["claude", "--model", "sonnet"]);
      // Claude Code's log by its pid's session id, else the newest file that names the folder.
      mkdirSync(join(home, ".claude", "sessions"), { recursive: true });
      mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
      writeFileSync(join(home, ".claude", "sessions", "4242.json"), JSON.stringify({ sessionId: "s-1" }));
      writeFileSync(join(home, ".claude", "projects", "p", "s-1.jsonl"), "{}\n");
      expect(findLog({ app: "claude-code", pid: "4242", created: NOW, cwd: "/repo", home })).toBe(join(home, ".claude", "projects", "p", "s-1.jsonl"));
      writeFileSync(join(home, ".claude", "projects", "p", "other.jsonl"), JSON.stringify({ cwd: "/repo" }));
      expect(findLog({ app: "codex", pid: "", created: NOW, cwd: "/repo", home })).toBe(join(home, ".claude", "projects", "p", "other.jsonl"));
      const big = join(home, ".claude", "projects", "p", "big.jsonl");
      writeFileSync(big, "x".repeat(70_000) + "\n" + JSON.stringify({ cwd: "/big/repo" }) + "\n");
      expect(findLog({ app: "codex", pid: "", created: NOW, cwd: "/big/repo", home })).toBe(big);
      expect(findLog({ app: "codex", pid: "", created: 0, cwd: "/repo", home })).toBeNull();
      // An omp session folder's sidecar files are not its session log, even when newer.
      mkdirSync(join(home, ".omp", "agent", "sessions", "-repo"), { recursive: true });
      const session = join(home, ".omp", "agent", "sessions", "-repo", "2026-12-01_0199_sess.jsonl");
      writeFileSync(session, JSON.stringify({ type: "session", cwd: "/omp/repo" }));
      utimesSync(session, new Date(NOW - 1000), new Date(NOW - 1000));
      const changes = join(home, ".omp", "agent", "sessions", "-repo", "2026-12-01_0199_sess", "changes.jsonl");
      mkdirSync(join(home, ".omp", "agent", "sessions", "-repo", "2026-12-01_0199_sess"), { recursive: true });
      writeFileSync(changes, JSON.stringify({ type: "change", cwd: "/omp/repo" }));
      utimesSync(changes, new Date(NOW), new Date(NOW));
      expect(findLog({ app: "omp", pid: "", created: NOW - 5000, cwd: "/omp/repo", home })).toBe(session);
      // A newer session whose header cwd merely starts with this folder's name is not this folder's.
      const sibling = join(home, ".omp", "agent", "sessions", "-repo-shadow", "2026-12-01_0199_sib.jsonl");
      mkdirSync(join(home, ".omp", "agent", "sessions", "-repo-shadow"), { recursive: true });
      writeFileSync(sibling, JSON.stringify({ type: "session", cwd: "/omp/repo-shadow" }));
      utimesSync(sibling, new Date(NOW), new Date(NOW));
      expect(findLog({ app: "omp", pid: "", created: NOW - 5000, cwd: "/omp/repo", home })).toBe(session);
      // omp and pi look only at their own roots: a newer log from another agent naming the same
      // folder is not theirs.
      const codex = join(home, ".codex", "sessions", "rollout.jsonl");
      mkdirSync(join(home, ".codex", "sessions"), { recursive: true });
      writeFileSync(codex, JSON.stringify({ cwd: "/omp/repo" }));
      utimesSync(codex, new Date(NOW), new Date(NOW));
      expect(findLog({ app: "omp", pid: "", created: NOW - 5000, cwd: "/omp/repo", home })).toBe(session);
      expect(findLog({ app: "oh-my-pi", pid: "", created: NOW - 5000, cwd: "/omp/repo", home })).toBe(session);
      mkdirSync(join(home, ".pi", "agent", "sessions", "--repo"), { recursive: true });
      const pi = join(home, ".pi", "agent", "sessions", "--repo", "2026-12-01_0199_pi.jsonl");
      writeFileSync(pi, JSON.stringify({ type: "session", cwd: "/pi/repo" }));
      utimesSync(pi, new Date(NOW - 1000), new Date(NOW - 1000));
      const ompNewer = join(home, ".omp", "agent", "sessions", "-repo", "2026-12-01_0199_new.jsonl");
      writeFileSync(ompNewer, JSON.stringify({ type: "session", cwd: "/pi/repo" }));
      utimesSync(ompNewer, new Date(NOW), new Date(NOW));
      expect(findLog({ app: "pi", pid: "", created: NOW - 5000, cwd: "/pi/repo", home })).toBe(pi);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the tab's screen is saved, its workers are named, the new agent starts and the old one ends", async () => {
    const { dir, home, appHome } = sandbox();
    try {
      // No command of its own: the Assistant template starts, with the handoff as its first words.
      writeFileSync(join(home, ".config", "herdr-core", "templates", "assistant.md"),
        "---\nname: assistant\ndescription: x\n---\nYou are the Assistant.\n");
      const calls: string[][] = [];
      const old = {
        address: "t1", state: "live", cwd: "/repo", created_ms: NOW - 60_000, foreground: { pid: 7 },
        status: { app: "claude-code" },
        labels: { "herdr.space": "alpha", "herdr.tab": "tab1", "herdr.role": "assistant" },
      };
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "get") return JSON.stringify(args[1] === "t1" ? old : { address: args[1], name: "hat-4", labels: {} });
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("--label")
          ? [{ address: "t2", parent: "t1" }, { address: "t1" }]
          : [{ address: "t2", parent: "t1" }] });
        if (args[0] === "read") return "the last screen";
        if (args[0] === "run") return JSON.stringify({ address: "t9", first_message: { sent: false } });
        return "";
      };
      const next = await restartAssistant({
        terminal: "t1", argv: [], run, home, appHome, now: NOW,
      });
      expect(next).toBe("t9");
      // The screen is saved where the handoff says it is.
      const saved = readdirSync(join(appHome, "data", "assistant", "handoff"));
      expect(saved).toEqual(["t1-1700000000.txt"]);
      expect(readFileSync(join(appHome, "data", "assistant", "handoff", saved[0]), "utf8")).toBe("the last screen");
      // It starts on the Assistant template with the handoff as its first words; the workers are
      // relabelled and named; a first message that didn't go out is sent; the old tab is ended.
      const started = calls.find((call) => call[0] === "run")!;
      expect(started.at(-2)).toBe("assistant");
      expect(started.join(" ")).toContain("herdr.role=assistant");
      expect(started.join(" ")).toContain("herdr.tab=tab1");
      expect(calls.some((call) => call[0] === "label" && call[1] === "t2" && call[2] === "herdr.assistant=tab1")).toBe(true);
      // The handoff is the template's first message: nothing is typed into the new agent.
      expect(started.at(-1)).toContain("You are taking over this tab from claude-code (t1), which was restarted.");
      expect(started.at(-1)).toContain("Workers the previous assistant started, still running: t2 (hat-4).");
      expect(calls.some((call) => call[0] === "send")).toBe(false);
      expect(calls.some((call) => call[0] === "kill" && call[1] === "t1")).toBe(true);
      expect(calls.some((call) => call[0] === "rm" && call[1] === "t1")).toBe(true);
      // The one-off template is gone again.
      expect(readdirSync(join(home, ".config", "herdr-core", "templates"))).toEqual(["assistant.md"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an argv goes in as a one-off template with the system prompt for Claude, and a tab with neither space nor chat is refused", async () => {
    const { dir, home, appHome } = sandbox();
    try {
      // No command of its own: the Assistant template starts, with the handoff as its first words.
      writeFileSync(join(home, ".config", "herdr-core", "templates", "assistant.md"),
        "---\nname: assistant\ndescription: x\n---\nYou are the Assistant.\n");
      const calls: string[][] = [];
      const old = { address: "t1", state: "live", cwd: "/repo", created_ms: NOW, status: { app: "claude-code" },
        labels: { "herdr.space": "alpha", "herdr.tab": "tab1", "herdr.role": "assistant", "herdr.chat": "chat1", "herdr.chat.origin": "t0" } };
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "get") return JSON.stringify(old);
        if (args[0] === "ls") return JSON.stringify({ terminals: [] });
        if (args[0] === "run") {
          const template = join(home, ".config", "herdr-core", "templates", `${args.at(-1)!}.md`);
          const written = readFileSync(template, "utf8");
          expect(written).toContain("--append-system-prompt \"$(printf %s '");
          expect(written).toContain("--permission-mode auto");
          expect(written).toContain("command: for v in $(env");
          return JSON.stringify({ address: "t9", first_message: { sent: true } });
        }
        return "";
      };
      expect(await restartAssistant({ terminal: "t1", argv: ["claude", "--model", "sonnet"], run, home, appHome, now: NOW })).toBe("t9");
      const started = calls.find((call) => call[0] === "run")!;
      expect(started.join(" ")).toContain("--keep --label herdr.chat=chat1 --label herdr.chat.origin=t0");
      // Neither a space/tab nor a chat pane: refused before anything is started.
      const bare: RuntimeRunner = async (_file, args) => (args[0] === "get" ? JSON.stringify({ address: "t1", labels: {} }) : "");
      await expect(restartAssistant({ terminal: "t1", argv: ["claude"], run: bare, home, appHome, now: NOW }))
        .rejects.toThrow("the terminal has no space/tab or chat pane");
      await expect(restartAssistant({ terminal: "vm/t1", argv: ["claude"], run: bare, home, appHome, now: NOW }))
        .rejects.toThrow("local assistant restart requires a local terminal address");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an omp restart carries the Collie allow overlay and the chosen permission mode", async () => {
    const { dir, home, appHome } = sandbox();
    try {
      writeFileSync(join(home, ".config", "herdr-core", "templates", "assistant.md"),
        "---\nname: assistant\ndescription: x\n---\nYou are the Assistant.\n");
      const calls: string[][] = [];
      const old = { address: "t1", state: "live", cwd: "/repo", created_ms: NOW, status: { app: "claude-code" },
        labels: { "herdr.space": "alpha", "herdr.tab": "tab1", "herdr.role": "assistant", "herdr.chat": "chat1" } };
      const run: RuntimeRunner = async (_file, args) => {
        calls.push(args);
        if (args[0] === "get") return JSON.stringify(old);
        if (args[0] === "ls") return JSON.stringify({ terminals: [] });
        if (args[0] === "run") {
          const template = join(home, ".config", "herdr-core", "templates", `${args.at(-1)!}.md`);
          const written = readFileSync(template, "utf8");
          expect(written).toContain(`--config=${join(appHome, "data", "omp-allow.yml")}`);
          expect(written).toContain("--approval-mode=write");
          expect(existsSync(join(appHome, "data", "omp-allow.yml"))).toBe(true);
          return JSON.stringify({ address: "t9", first_message: { sent: true } });
        }
        return "";
      };
      expect(await restartAssistant({
        terminal: "t1", argv: ["omp", "--model=x", "--approval-mode=write"], run, home, appHome, now: NOW,
      })).toBe("t9");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
