// Restart an agent in its tab; a Assistant stays parked behind its chat. The tab's last screen
// is saved, its session log is named in the handoff, the workers it started are told to report
// to the new agent, and the old terminal is ended. IO only.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLEAN_ENV, ownArgv, shellQuote } from "../../kernel/launch-argv.ts";
import { LABELS } from "../../kernel/labels.ts";
import { ensureOmpAllow, ompConfigPath } from "../../kernel/omp-allow.ts";
import { skillBlock } from "../agent/skill.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";
import { sessionFile, sessionHeader, sessionOf } from "./sessions.ts";

export type Json = Record<string, any>;

/** A template's `command:` and its body; null when it can't be read. */
export function parseTemplate(path: string): { command: string; body: string } | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!match) return { command: "", body: text };
  const command = match[1].split("\n").find((line) => line.startsWith("command:"))?.split(":").slice(1).join(":").trim() ?? "";
  return { command, body: text.slice(match[0].length) };
}

/** A resumed Claude session already has its system prompt; passing it again exits 129. */
export function withoutSystemPrompt(argv: string[]): string[] {
  const out: string[] = [];
  let skip = false;
  for (const value of argv) {
    if (skip) {
      skip = false;
      continue;
    }
    if (["--append-system-prompt", "--system-prompt"].includes(value)) {
      skip = true;
      continue;
    }
    if (value.startsWith("--append-system-prompt=") || value.startsWith("--system-prompt=")) continue;
    out.push(value);
  }
  return out;
}

/** The agent's session log: Claude Code's by its pid's session id, else the newest file under the
 *  agents' log roots that names this folder and was written since the terminal was created. */
export function findLog(input: { app: string; pid: string; created: number; cwd: string; home: string }): string | null {
  const { home } = input;
  if (input.app === "claude-code" && input.pid) {
    try {
      const sid = JSON.parse(readFileSync(join(home, ".claude", "sessions", `${input.pid}.json`), "utf8")).sessionId;
      if (sid) {
        const projects = join(home, ".claude", "projects");
        const found = existsSync(projects) ? readdirSync(projects, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name === `${sid}.jsonl`)
          .map((entry) => join(entry.parentPath ?? projects, entry.name)) : [];
        if (found.length > 0) return found[0];
      }
    } catch { /* no session file */ }
  }
  if (!input.created) return null;
  const ompRoot = join(home, ".omp", "agent", "sessions");
  const piRoot = join(home, ".pi", "agent", "sessions");
  // omp and pi keep their own sessions; a restart of one looks only at its own root, so a newer
  // log from another agent in the same folder is never handed over as its session.
  const roots = input.app === "omp" || input.app === "oh-my-pi" ? [ompRoot]
    : input.app === "pi" ? [piRoot]
    : [join(home, ".claude", "projects"), join(home, ".codex", "sessions"), ompRoot, piRoot, join(home, ".local", "share", "opencode")];
  const candidates: [number, string][] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries: string[] = [];
    try { entries = readdirSync(root, { recursive: true }); } catch { continue; }
    for (const relative of entries) {
      const path = join(root, relative);
      try {
        const stat = statSync(path);
        if (!stat.isFile() || ![".jsonl", ".json"].includes(path.slice(path.lastIndexOf(".")))) continue;
        const omppi = root === ompRoot || root === piRoot;
        // omp/pi session folders also hold sidecar jsonl files (changes, subagent notes): only a
        // `<name>_<id>.jsonl` session file is theirs.
        if (omppi && !sessionFile(path, root === ompRoot ? "omp" : "pi")) continue;
        if (stat.mtimeMs >= input.created / 1000 - 1 && (omppi ? sessionHeader(path) === input.cwd : readFileSync(path, "utf8").includes(input.cwd))) candidates.push([stat.mtimeMs, path]);
      } catch { /* not readable */ }
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return candidates[candidates.length - 1][1];
}

/** Restart an agent in its tab; the new terminal's address. */
export async function restartAssistant(input: {
  terminal: string; argv: string[]; chat?: string | null; resume?: boolean;
  run: RuntimeRunner; home: string; appHome: string; now: number;
}): Promise<string> {
  const { run, home, now } = input;
  const old = input.terminal;
  if (old.includes("/")) throw new Error("local assistant restart requires a local terminal address");
  let argv = input.argv;
  if (!Array.isArray(argv) || !argv.every((value) => typeof value === "string")) throw new Error("--argv must be a JSON array of strings");
  if (input.resume) argv = withoutSystemPrompt(argv);
  // omp gets Collie's own-command allow overlay, as task launches do; a switched assistant
  // otherwise stops for approval on every `collie` call.
  if (argv[0]?.split("/").at(-1) === "omp") {
    const ompConfig = ensureOmpAllow(ompConfigPath({ HOME: input.home, HERDR_APP_HOME: input.appHome }));
    argv = ownArgv(argv, { entry: process.env.COLLIE_ENTRY ?? "collie", browserPath: null, ompConfig });
  }

  const hc = async (args: string[]): Promise<string> => {
    try {
      return await run("hc", args);
    } catch (error) {
      throw new Error(String(error instanceof Error ? error.message : error).trim() || `hc ${args[0]} failed`);
    }
  };
  const hcJson = async (args: string[]): Promise<Json> => {
    const out = await hc(args);
    try {
      return JSON.parse(out);
    } catch {
      throw new Error(`hc ${args[0]} returned invalid JSON`);
    }
  };
  const quietly = async (args: string[]): Promise<string> => {
    try { return await run("hc", args); } catch { return ""; }
  };

  const info = await hcJson(["get", old, "--json"]);
  const labels = info.labels ?? {};
  const space = labels[LABELS.space] ?? "";
  const tab = labels[LABELS.tab] ?? labels[LABELS.assistantTab] ?? "";
  const role = labels[LABELS.role] ?? "";
  const chat = input.chat || labels[LABELS.chat] || "";
  if (!((space && tab) || chat)) throw new Error("the terminal has no space/tab or chat pane");
  const cwd = info.cwd ?? "";
  const app = info.status?.app ?? info.agent ?? "";
  const pid = String(info.foreground?.pid ?? "");
  const created = Number(info.created_ms ?? 0);

  const handoffDir = join(input.appHome, "data", "assistant", "handoff");
  mkdirSync(handoffDir, { recursive: true });
  const screen = join(handoffDir, `${old}-${Math.floor(now / 1000)}.txt`);
  writeFileSync(screen, await quietly(["read", old, "--lines", "400"]), "utf8");
  // omp/pi: the process's own open session file first, so two agents in one folder never swap
  // logs; then the newest session in its folder.
  const own = (app === "omp" || app === "oh-my-pi" || app === "pi") && pid ? await sessionOf(pid, home) : null;
  const log = own?.log && sessionHeader(own.log) === cwd ? own.log : findLog({ app, pid, created, cwd, home });
  const was = app || "the previous agent";
  let handoff = `You are taking over this tab from ${was} (${old}), which was restarted.`;
  if (log) handoff += ` Its session log is ${log}: read the recent part to pick up where it left off.`;
  handoff += ` Its last screen is saved in ${screen}.`;

  if (role === "assistant") {
    const workers = new Set<string>();
    for (const term of (await hcJson(["ls", "--json"])).terminals ?? []) {
      if (term.parent === old) workers.add(term.address);
    }
    for (const term of (await hcJson(["ls", "--json", "--label", `${LABELS.assistant}=${tab}`])).terminals ?? []) {
      if (term.address !== old) workers.add(term.address);
    }
    const mine = [...workers].filter(Boolean).sort();
    if (mine.length > 0) {
      const listed: string[] = [];
      for (const worker of mine) {
        await quietly(["label", worker, `${LABELS.assistant}=${tab}`]);
        const item = await hcJson(["get", worker, "--json"]);
        listed.push(` ${worker} (${item.name || item.labels?.where || ""})`);
      }
      handoff += ` Workers the previous assistant started, still running:${listed.join("")}`
        + `. They report to ${old}: watch each with hc wait <t> and tell each to report to you from now on.`;
    }
  }

  let newLabels = ["--label", `herdr.space=${space}`, "--label", `herdr.tab=${tab}`];
  if (role === "assistant") newLabels = [...newLabels, "--label", `${LABELS.role}=assistant`];
  if (chat) {
    const origin = labels[LABELS.chatOrigin] || old;
    newLabels = ["--keep", "--label", `${LABELS.chat}=${chat}`, "--label", `${LABELS.chatOrigin}=${origin}`];
    for (const key of [LABELS.chatSlot, LABELS.assistantSpace, LABELS.assistantTab]) {
      if (labels[key]) newLabels = [...newLabels, "--label", `${key}=${labels[key]}`];
    }
    if (role === "assistant") newLabels = [...newLabels, "--label", `${LABELS.role}=assistant`];
  }

  const parsed = parseTemplate(join(home, ".config", "herdr-core", "templates", "assistant.md")) ?? { command: "", body: "" };
  const ownCommand = parsed.command;
  // The pane's Assistant gets the CLI skill the way the headless one does: by description, its
  // body read from the file when it needs it.
  const body = `${parsed.body.trim()}\n\n${skillBlock(join(home, ".config", "collie", "skills", "cli", "SKILL.md"))}`.trim();
  const cwdArgs = cwd ? ["--cwd", cwd] : [];
  let next: string | undefined;

  if (input.resume) {
    if (argv.length === 0) throw new Error("--resume needs --argv");
    const key = argv[0].split("/").at(-1)!;
    const out = JSON.parse(await hc(["run", "--bg", "--json", "--no-parent", ...cwdArgs, ...newLabels,
      "--label", `${LABELS.agent}=${key}`, "--", "sh", "-c", `${CLEAN_ENV} exec "$@"`, "herdr-clean", ...argv]) || "{}");
    next = out.address;
  } else if (argv.length === 0 && role === "assistant" && !ownCommand) {
    const out = JSON.parse(await hc(["run", "--bg", "--json", "--no-parent", ...cwdArgs, ...newLabels, "assistant", handoff]) || "{}");
    next = out.address;
  } else {
    if (argv.length === 0 && !(role === "assistant" && ownCommand)) throw new Error("nothing to restart: pass --argv");
    let line: string;
    let key: string;
    if (ownCommand && argv.length === 0) {
      line = ownCommand.startsWith("exec ") ? ownCommand.slice(5).trim() : ownCommand.trim();
      key = line.split(/\s+/)[0].split("/").at(-1)!;
    } else {
      line = argv.map(shellQuote).join(" ");
      key = argv[0].split("/").at(-1)!;
      if (key === "codex" && !argv.includes("--no-daemon")) line += " --no-daemon";
    }
    let msg = handoff;
    if (role === "assistant" && body) {
      const isClaude = line.split(/\s+/)[0].split("/").at(-1) === "claude";
      if (isClaude && !line.includes("--append-system-prompt") && !line.includes("--system-prompt")) {
        if (!line.includes("--permission-mode")) line += " --permission-mode auto";
        const encoded = Buffer.from(body, "utf8").toString("base64");
        line += ` --append-system-prompt "$(printf %s '${encoded}' | base64 -d)"`;
      } else {
        msg = `${body}\n\n${handoff}`;
      }
    }
    const one = `herdr-handoff-${process.pid}`;
    const template = join(home, ".config", "herdr-core", "templates", `${one}.md`);
    writeFileSync(template, `---\nname: ${one}\ndescription: A one-off Herdr handoff, removed after use.\n`
      + `command: ${CLEAN_ENV} exec ${line}\n---\n${msg}\n`, "utf8");
    try {
      const out = JSON.parse(await hc(["run", "--bg", "--json", "--no-parent", ...cwdArgs, ...newLabels,
        "--label", `${LABELS.agent}=${key}`, one]) || "{}");
      next = out.address;
      if (next && out.first_message?.sent === false) {
        await quietly(["wait", next, "--timeout", "90"]);
        await quietly(["send", next, msg]);
      }
    } finally {
      try { unlinkSync(template); } catch { /* already gone */ }
    }
  }

  if (!next) throw new Error("the agent did not restart");
  await quietly(["kill", old]);
  await quietly(["rm", old]);
  return next;
}
