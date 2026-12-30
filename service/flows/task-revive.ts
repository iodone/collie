// Agents come back after a crash, a power loss or a reboot.
//
// herdr-core keeps a kept terminal through a lost program but never runs it again: the terminal
// comes back with its labels and a plain shell. So while an Assistant or a task's agent runs, this
// pass records on its terminal (label herdr.resume) how to start it again on its own session; a
// terminal whose process changed since, and where no agent runs now, gets its agent typed back
// into that shell — the same terminal, labels, chat and task, resuming that very session.

import { CLEAN_ENV, ownArgv, shellQuote } from "../../kernel/launch-argv.ts";
import { LABELS } from "../../kernel/labels.ts";
import { agentRunning, SHELLS } from "../../plugins/herdr/agents.ts";
import { ensureOmpAllow } from "../../kernel/omp-allow.ts";
import { statusWord } from "../../kernel/task-status.ts";
import { sessionOf } from "../../plugins/herdr/sessions.ts";
import { OMP_RESUME_BARE, OMP_RESUME_VALUE, OMP_VALUE, PI_RESUME_BARE, PI_RESUME_VALUE, PI_VALUE } from "../../core/agents.js";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { readList, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const LABEL = LABELS.resume;
const ASSISTANT_TEMPLATES = ["assistant"];
/** Claude Code: "No conversation found with session ID: …". Codex: "ERROR: No saved session found…". */
const LOST = /\bno (?:saved )?(?:conversation|session|rollout)\b.*\bfound\b|\b(?:conversation|session)\b.*\bnot found\b/i;
const FRESH = "Your earlier session is gone, so this is a new one that remembers none of it. Check what is already here "
  + "and preserve existing work.";
const CUT = "Herdr restarted (a crash, power loss or reboot) while you were working, and your session is resumed. "
  + "Carry on where you left off.";
const LOOK_MS = 10 * 60_000;

/** Flags whose next word is their value, so it isn't taken for a first message. */
const CLAUDE_VALUE = new Set(["--add-dir", "--mcp-config", "--append-system-prompt", "--system-prompt", "--allowedTools",
  "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--agent", "--agents", "--plugin-dir", "--fallback-model",
  "--output-format", "--input-format", "--name", "--setting-sources", "--betas", "--debug-file",
  "--model", "--effort", "--settings", "--permission-mode"]);
const CODEX_VALUE = new Set(["-c", "--config", "-m", "--model", "-p", "--profile", "-s", "--sandbox", "-a", "--ask-for-approval",
  "-C", "--cd", "--add-dir", "-i", "--image", "--enable", "--disable", "--local-provider", "--oss"]);

export type AgentKind = "claude" | "codex" | "omp" | "pi";

const kindOf = (word: unknown): AgentKind | null => {
  const base = String(word ?? "").split("/").at(-1);
  return base === "claude" || base === "codex" || base === "omp" || base === "pi" ? base : null;
};

/** (kind, argv) for starting the agent in `argv` again: from its agent word on, without what
 *  resumed a conversation or its first message; or (null, null). */
export function baseArgv(argv: unknown): [AgentKind | null, string[] | null] {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const at = list.findIndex((word, index) => (index === 0 || !word.startsWith("-")) && kindOf(word));
  if (at < 0) return [null, null];
  const kind = kindOf(list[at])!;
  const rest = list.slice(at + 1);
  const out = [list[at]];
  let i = 0;
  while (i < rest.length) {
    const word = rest[i];
    if (kind === "claude") {
      if (["--resume", "-r", "--session-id"].includes(word)) {
        i += i + 1 < rest.length && !rest[i + 1].startsWith("-") ? 2 : 1;
        continue;
      }
      if (/^--(resume|session-id)=/.test(word) || ["--continue", "-c", "--fork-session"].includes(word)) { i += 1; continue; }
      if (CLAUDE_VALUE.has(word) && i + 1 < rest.length) { out.push(word, rest[i + 1]); i += 2; continue; }
    } else if (kind === "codex") {
      if (i === 0 && ["resume", "fork"].includes(word)) {
        i += i + 1 < rest.length && !rest[i + 1].startsWith("-") ? 2 : 1;
        continue;
      }
      if (word === "--last") { i += 1; continue; }
      if (CODEX_VALUE.has(word) && i + 1 < rest.length) { out.push(word, rest[i + 1]); i += 2; continue; }
    } else {
      const resumeValue = kind === "omp" ? OMP_RESUME_VALUE : PI_RESUME_VALUE;
      const resumeBare = kind === "omp" ? OMP_RESUME_BARE : PI_RESUME_BARE;
      const value = kind === "omp" ? OMP_VALUE : PI_VALUE;
      if (resumeBare.has(word)) { i += 1; continue; }
      if (resumeValue.has(word)) {
        i += i + 1 < rest.length && !rest[i + 1].startsWith("-") ? 2 : 1;
        continue;
      }
      if ([...resumeValue].some((flag) => word.startsWith(`${flag}=`))) { i += 1; continue; }
      if (value.has(word) && i + 1 < rest.length) { out.push(word, rest[i + 1]); i += 2; continue; }
    }
    // A word that isn't a flag or a flag's value: a session's id or a first message.
    if (word.startsWith("-")) out.push(word);
    i += 1;
  }
  return [kind, out];
}

/** argv (baseArgv's) resuming `session`, with a first message when given. */
export function resumeArgv(kind: string, argv: string[], session: string, message?: string | null): string[] {
  const tail = message ? [message] : [];
  if (kind === "claude") return [...argv, "--resume", session, ...tail];
  if (kind === "omp") return [...argv, `--resume=${session}`, ...tail];
  if (kind === "pi") return [...argv, "--session-id", session, ...tail];
  return [argv[0], "resume", ...argv.slice(1), session, ...tail];
}

/** A new agent's first message once its session is gone. */
export function lostMessage(ref?: string | null, template?: string | null): string {
  let message = `<restart>${FRESH}</restart>`;
  if (ref) message += `\n\nYou work on task ${ref}: read its brief with \`collie task show ${ref}\` and carry on from what is already done.`;
  const body = (template ?? "").split(/^---[ \t]*$/m).slice(2).join("---").trim();
  if (body) message += `\n\n${body}`;
  return message;
}

/** The line typed into the recovered shell: into the agent's folder, then the agent. */
export function shellLine(shell: string, cwd: string | null | undefined, env: Record<string, string>, argv: string[], direct = false): string {
  let words = argv.map((word) => shellQuote(String(word))).join(" ");
  const base = String(shell ?? "").split("/").at(-1) ?? "";
  if (!["bash", "zsh", "sh", "dash", "ksh", "fish"].includes(base)) return words;
  // It started without the person's shell, so their aliases and functions stay out now too.
  if (direct) words = `command ${words}`;
  const pre = Object.entries(env ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => `${key}=${shellQuote(String(value))}`).join(" ");
  const command = pre ? `${pre} ${words}` : words;
  const line = cwd ? `cd ${shellQuote(cwd)} && ${command}` : command;
  // The recovered shell has the holder's environment: clear a parent Claude Code session's markers
  // first (fish has no for-in-do).
  return base === "fish" ? line : `${CLEAN_ENV} ${line}`;
}

const readRecord = (terminal: Json): Json | null => {
  try {
    const record = JSON.parse(terminal.labels?.[LABEL] ?? "null");
    return record && typeof record === "object" && !Array.isArray(record) ? record as Json : null;
  } catch {
    return null;
  }
};

const writeRecord = async (run: RuntimeRunner, terminal: Json, record: Json): Promise<boolean> => {
  try {
    await run("hc", ["label", String(terminal.address), `${LABEL}=${JSON.stringify(record)}`]);
    return true;
  } catch {
    return false;
  }
};

/** An Assistant or a task's agent (its worker or reviewer): what comes back. */
const watched = (terminal: Json): boolean =>
  terminal.labels?.[LABELS.role] === "assistant" || ASSISTANT_TEMPLATES.includes(String(terminal.template)) || Boolean(terminal.labels?.[LABELS.task]);

/** A task agent's task id from its old title-based or new role-based name. */
export function taskRef(terminal: Json): string | null {
  const found = /^(?:[a-z]+-)?([a-z][a-z0-9]*)-(\d+)(?:-|$)/.exec(String(terminal.name ?? ""));
  return found && terminal.labels?.[LABELS.task] ? `${found[1].toUpperCase()}-${found[2]}` : null;
}

/** What the agent's launch set besides its argv: a task's browser. */
const envOf = (terminal: Json): Record<string, string> => {
  const key = terminal.labels?.[LABELS.task];
  return key ? { HERDR_BROWSER_TASK: String(key) } : {};
};

/** How to start the running agent in `terminal` again on its own session, or null. */
async function recordOf(terminal: Json, home: string): Promise<Json | null> {
  const foreground = terminal.foreground ?? {};
  const pid = foreground.pid;
  if (!pid) return null;
  const [kind, argv] = baseArgv(terminal.argv);
  const launch = Array.isArray(terminal.argv) ? terminal.argv.map(String) : [];
  // Its launch argv says how it started (in the person's shell, as a task's agent, or not).
  const shell = kind && argv ? launch.slice(0, launch.indexOf(argv[0])).some((word) => SHELLS.has(word.split("/").at(-1) ?? "")) : true;
  let finalKind = kind;
  let finalArgv = argv;
  if (!finalKind) {
    const [fromProcess, processArgv] = baseArgv(foreground.argv);
    if (fromProcess && processArgv) { finalKind = fromProcess; finalArgv = processArgv; finalArgv[0] = fromProcess; }
  }
  if (!finalKind || !finalArgv) return null;
  const found = await sessionOf(pid, home);
  if (!found) return null;
  return {
    kind: finalKind, session: found.session, log: found.log, argv: finalArgv,
    cwd: foreground.cwd || terminal.cwd, pid: terminal.pid,
    working: ["working", "blocked"].includes(String(statusWord(terminal))), shell,
  };
}

/** A task agent's task (read only), or null (gone, archived). */
function taskOf(root: StoreRoot, terminal: Json): Json | null {
  const key = String(terminal.labels?.[LABELS.task] ?? "");
  const cut = key.lastIndexOf("#");
  const slug = cut > 0 ? key.slice(0, cut) : "";
  const number = cut > 0 ? key.slice(cut + 1) : "";
  if (!slug || !/^\d+$/.test(number)) return null;
  const data = readList(root, slug);
  return (data?.tasks ?? []).find((task: Json) => task.id === Number(number)) ?? null;
}

/** A task agent with no record of its own: the session its task recorded. */
function taskRecord(terminal: Json, task: Json | null, machine: { entry: string; browserPath: string | null; ompConfig?: string | null }): Json | null {
  const agent = (task?.agents ?? []).find((row: Json) => row.address === terminal.address);
  const [kind, argv] = baseArgv(agent?.argv);
  if (!kind || !argv) return null;
  return {
    kind, session: agent?.session ?? null, log: agent?.log ?? null,
    argv: terminal.labels?.[LABELS.role] === "reviewer" ? argv : ownArgv(argv, machine),
    cwd: terminal.cwd, pid: null, working: task?.state === "running", shell: true,
  };
}

/** (command, text) of a herdr-core template on this machine. */
function templateOf(home: string, name = "assistant"): [string | null, string | null] {
  let text: string;
  try { text = readFileSync(join(home, ".config", "herdr-core", "templates", `${name}.md`), "utf8"); } catch { return [null, null]; }
  const head = /^---\n([\s\S]*?)\n---/.exec(text);
  const command = head ? /^command:[ \t]*(.+)$/m.exec(head[1]) : null;
  return [command ? command[1].trim().replace(/^exec\s+/, "") : null, text];
}

/** A terminal the core gave a new process (a plain shell) since its agent ran there, and where no
 *  agent runs now. */
const restarted = (terminal: Json): boolean => {
  const foreground = String(terminal.foreground?.name ?? (terminal.argv ?? [""])[0] ?? "").split("/").at(-1) ?? "";
  return terminal.state === "live" && SHELLS.has(foreground) && !agentRunning(terminal);
};

const bareShell = (terminal: Json): boolean => {
  const argv = Array.isArray(terminal.argv) ? terminal.argv : [];
  return argv.length === 1 && SHELLS.has(String(argv[0]).split("/").at(-1) ?? "");
};

/** What to type into `terminal` now: (how, argv, direct) or null. `running`: the sessions agents
 *  run here now. */
async function plan(input: {
  terminal: Json; record: Json | null; running: Set<string>; now: number; root: StoreRoot; home: string;
  run: RuntimeRunner; machine: { entry: string; browserPath: string | null };
}): Promise<["running" | "resume" | "fresh", string[] | null, boolean] | null> {
  const { terminal, now } = input;
  const labels = terminal.labels ?? {};
  const assistant = labels[LABELS.role] === "assistant" || ASSISTANT_TEMPLATES.includes(String(terminal.template));
  // A task's agent only while its task is at work: a finished task's stays a shell.
  const task = labels[LABELS.task] ? taskOf(input.root, terminal) : null;
  if (labels[LABELS.task] && !["running", "ready"].includes(String(task?.state))) return null;

  let record = input.record;
  if (record && record.pid === terminal.pid) {
    // Typed here already: once more only when the resume said its session is gone.
    if (record.how !== "resume" || now - (record.sent || 0) > LOOK_MS) return null;
    const screen = await input.run("hc", ["read", String(terminal.address), "--lines", "40"]).catch(() => "");
    if (!LOST.test(screen.split("\n").slice(-30).join("\n"))) return null;
    record = { ...record, session: null };
  }
  if (!record) {
    // From before records (or lost before the first one): only a terminal the core plainly gave a shell.
    if (!bareShell(terminal)) return null;
    record = task ? taskRecord(terminal, task, input.machine) : null;
  }
  if (record?.session && input.running.has(String(record.session))) return ["running", null, false];
  if (record?.session && record.log && existsSync(String(record.log))) {
    return ["resume", resumeArgv(String(record.kind), record.argv, String(record.session), record.working ? CUT : null), !record.shell];
  }
  // Its session is gone: a new one, with the handover (and an Assistant's role, its template's words).
  let [command, template] = assistant ? templateOf(input.home, "assistant") : [null, null];
  if (assistant && !template) [command, template] = templateOf(input.home);
  const argv = record?.argv ?? (command ? command.split(/\s+/).filter(Boolean) : null);
  if (!argv) return null;
  return ["fresh", [...argv, lostMessage(taskRef(terminal), template)], !record?.shell];
}

export type ReviveOptions = {
  root: StoreRoot; now: number; run: RuntimeRunner; home: string;
  machine: { entry: string; browserPath: string | null; ompConfig?: string | null };
  report?: Json;
};

/** Records each running Assistant's and task agent's session here, and brings back the ones the
 *  core gave a plain shell. */
export async function revivePass(options: ReviveOptions): Promise<Json> {
  const report = options.report ?? {};
  const { run, now } = options;
  const machine = options.machine.ompConfig
    ? { ...options.machine, ompConfig: ensureOmpAllow(options.machine.ompConfig, options.machine.browserPath) }
    : options.machine;
  const listed = JSON.parse(await run("hc", ["ls", "--json"]) || "{}").terminals ?? [];
  const mine = listed.filter((terminal: Json) => !String(terminal.address).includes("/") && terminal.state === "live");
  const terminals: Json[] = [];
  for (const terminal of mine) {
    const full = JSON.parse(await run("hc", ["get", String(terminal.address), "--json"]).catch(() => "null") || "null");
    if (full && watched(full)) terminals.push(full);
  }

  const running = new Set<string>();
  const back: [Json, Json | null][] = [];
  for (const terminal of terminals) {
    const record = readRecord(terminal);
    if (agentRunning(terminal)) {
      const fresh = await recordOf(terminal, options.home);
      if (fresh) {
        running.add(String(fresh.session));
        const kept = Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => !["how", "sent"].includes(key)));
        if (JSON.stringify(kept) !== JSON.stringify(fresh)) await writeRecord(run, terminal, fresh);
      }
    } else if (restarted(terminal)) {
      back.push([terminal, record]);
    }
  }

  for (const [terminal, record] of back) {
    const step = await plan({ terminal, record, running, now, root: options.root, home: options.home, run, machine });
    if (!step) continue;
    const [how, stepArgv, direct] = step;
    // An omp task agent recorded before the allow overlay existed still gets it on revive.
    const argv = stepArgv && baseArgv(stepArgv)[0] === "omp" ? ownArgv(stepArgv, machine) : stepArgv;
    const next = { ...(record ?? {}), pid: terminal.pid, how, sent: now };
    if (argv) {
      const shell = String((terminal.argv ?? [""])[0] ?? "");
      try {
        await run("hc", ["send", String(terminal.address), shellLine(shell, next.cwd || terminal.cwd, envOf(terminal), argv, direct)]);
      } catch (error) {
        (report.revive_failed ??= []).push({ terminal: terminal.address, why: error instanceof Error ? error.message : String(error) });
        continue;
      }
    }
    // Marked as handled before anything else looks: the next tick types nothing here again.
    await writeRecord(run, terminal, next);
    (report.revived ??= []).push({ terminal: terminal.address, how, session: next.session ?? null });
  }
  return report;
}
