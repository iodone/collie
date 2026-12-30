// What an agent's session log says about why its task waits: the agent's own status line, the
// question its last message asks, the tool call it left open, and its own work still running in
// the background (Claude Code's shells, Monitors and agents; Codex's background terminals).
//
// IO: the log is read from disk. The clock and the task's helpers are passed in.

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import { LABELS } from "../../kernel/labels.ts";
import { fit, LINE_MAX, REASONS, statusWord, type StatusReader } from "../../kernel/task-status.ts";
import { parentOf } from "../herdr/agents.ts";
import { agentLog, heldAsk, logTail } from "./log.ts";
import { fromPerson, said, type Json } from "./provider.ts";

// Herdr's chat tags in an agent's words (mods/chat/log.js): reactions and <hc no-reply/>, a message
// from another terminal, task and GitHub news, <no-reply>. None of it is the agent speaking.
const CHAT_TAGS = /<(hc|herdr-news|herdr-github)\b[^>]*>[\s\S]*?<\/\1\s*>|<hc\b[^>]*\/>|<\/?no-reply\b[^>]*>|<hc\b[^\n]*/g;
const SHORT_ASK = 25;

/** An agent's words without Herdr's chat tags: "" when nothing else is left. */
export function spoken(text: unknown): string {
  return String(text ?? "").replace(CHAT_TAGS, "").trim();
}

/** The last sentence of a message that asks (ends in "?"), or "" when it asks without one. A
 *  short one ("Go?", "Shall I?") says nothing alone: the sentence before it makes it a question
 *  ("I'll take the window 30s to test the menu. Go?" -> "I'll take the window 30s to test the menu?"). */
export function askingSentence(text: string): string {
  const lines = text.split("\n").map((line) => line.replace(/^[ *_`>\-#]+|[ *_`>\-#]+$/g, "")).filter(Boolean);
  const sentences = lines.flatMap((line) => line.split(/(?<=[.!?:])\s+/).map((part) => part.replace(/^[ *_`]+|[ *_`]+$/g, "")).filter(Boolean));
  for (let i = sentences.length - 1; i >= 0; i--) {
    const ask = sentences[i];
    if (!ask.replace(/[ *_`"')]+$/, "").endsWith("?")) continue;
    let before = i ? sentences[i - 1] : "";
    if (ask.length >= SHORT_ASK || !before) return ask;
    if (`${before} ${ask}`.length <= LINE_MAX) return `${before} ${ask}`;
    before = before.replace(/[ .:;!]+$/, "");
    return before.length < LINE_MAX ? `${before}?` : `${fit(before, LINE_MAX - 1).replace(/…$/, "")}…?`;
  }
  return "";
}

/** Why an agent that ended its turn without saying ready waits: the question its last message
 *  asks, cut to LINE_MAX, "Waits for your reply" when no sentence can be told, or null when it
 *  didn't ask. Only the log's tail is read. */
export function lastQuestion(task: Json, address?: string): string | null {
  for (const entry of [...logTail(agentLog(task, address), 65_536)].reverse()) {
    if (fromPerson(entry) !== null) return null; // the person wrote after it: no open question
    const text = spoken(said(entry));
    if (!text) continue;
    if (!/\?(?=[\s*_`"')\]]|$)/.test(text)) return null;
    const question = askingSentence(text);
    return question ? fit(question) : REASONS.reply;
  }
  return null;
}

/** When its agent's current turn began: the last time someone wrote to it (its log's timestamp,
 *  ms), or null when its log doesn't say. */
export function turnBegan(task: Json, address?: string): number | null {
  for (const entry of [...logTail(agentLog(task, address), 131_072)].reverse()) {
    if (fromPerson(entry) === null) continue;
    const at = Date.parse(String(entry.timestamp ?? "").replace("Z", "+00:00"));
    return Number.isNaN(at) ? null : at;
  }
  return null;
}

/** The agent's own words for why it waits: its latest status line (`collie task status`), when it
 *  set one since its turn began. Agents set it before they ask or stop to wait; what Herdr
 *  works out (its question, its last sentence) is only for when it didn't. */
export function ownLine(task: Json, address?: string): string | null {
  const progress = task.progress ?? {};
  // Herdr's own words ("Working again": back_to_work()) are never the agent's reason.
  if (!progress.text || progress.by) return null;
  const began = turnBegan(task, address);
  if (began && (progress.set || progress.at || 0) < began) return null;
  const text = fit(progress.text);
  return text.slice(0, 1).toUpperCase() + text.slice(1);
}

/** Why an agent that ended its turn without saying ready waits: the question its last message
 *  asks, else that message's last sentence, cut to LINE_MAX at a word, else "Waits for your
 *  reply" (nothing said since the person last wrote). */
export function lastWords(task: Json, address?: string): string {
  for (const entry of [...logTail(agentLog(task, address), 65_536)].reverse()) {
    if (fromPerson(entry) !== null) break;
    let text = spoken(said(entry));
    if (!text) continue;
    const question = lastQuestion(task, address);
    if (question) return question;
    text = text.replace(/```[\s\S]*?(```|$)/g, "");
    const lines = text.split("\n").map((line) => line.replace(/^[ *_`>\-#|]+|[ *_`>\-#|]+$/g, "")).filter(Boolean);
    for (const line of [...lines].reverse()) {
      const parts = line.split(/(?<=[.!?])\s+/).map((part) => part.replace(/^[ *_`]+|[ *_`]+$/g, "")).filter(Boolean);
      if (parts.length > 0) return fit(parts.at(-1)!);
    }
    break;
  }
  return REASONS.reply;
}

const firstLine = (value: unknown): string => String(value ?? "").split("\n")[0];

/** What a permission is for, as the chat's card says it (mods/chat/asks.js words()): "Run:
 *  npm test", "Edit mods/chat/main.js", "Fetch github.com"; null for a tool it can't name. */
export function permissionWords(tool: string, value: Json, cwd?: string | null, home = ""): string | null {
  const rel = (file: unknown): string => {
    const path = String(file ?? "");
    const out = cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1)
      : home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
    return out.length <= 32 ? out : basename(path);
  };
  if (tool === "Bash" || (["shell", "exec_command", "local_shell"].includes(tool) && value.command)) {
    const command = value.command ?? value.cmd;
    if (!command) return null;
    return `Run: ${firstLine(Array.isArray(command) ? command.join(" ") : command)}`;
  }
  if (tool === "Write" || tool === "Read") return value.file_path ? `${tool} ${rel(value.file_path)}` : null;
  if (["Edit", "MultiEdit", "NotebookEdit"].includes(tool)) {
    const file = value.file_path ?? value.notebook_path;
    return file ? `Edit ${rel(file)}` : null;
  }
  if ((tool === "Glob" || tool === "Grep") && value.pattern) return `Search for ${value.pattern}`;
  if (tool === "WebFetch" && value.url) return `Fetch ${String(value.url).replace(/^[a-z]+:\/\//, "").split("/")[0]}`;
  if (tool === "WebSearch" && value.query) return `Search the web: ${value.query}`;
  const lower = String(tool ?? "").toLowerCase();
  if (lower === "bash") {
    const command = value.command ?? value.cmd;
    if (command) return `Run: ${firstLine(Array.isArray(command) ? command.join(" ") : command)}`;
  }
  if (lower === "read" || lower === "write") {
    const file = value.path ?? value.file_path;
    if (file) return `${lower === "read" ? "Read" : "Write"} ${rel(file)}`;
  }
  if (lower === "edit") {
    const file = value.path ?? value.file_path ?? (typeof value.input === "string" ? /^@@:(?:open|update|add|delete)\s+(.+)$/m.exec(value.input)?.[1] : null);
    if (file) return `Edit ${rel(file)}`;
  }
  if (["grep", "glob", "find", "ls"].includes(lower)) {
    if (value.pattern) return `Search for ${value.pattern}`;
    if (value.path) return `List ${rel(value.path)}`;
  }
  if ((lower === "web_search" || lower === "search") && value.query) return `Search the web: ${value.query}`;
  if (["fetch", "web_fetch"].includes(lower) && value.url) return `Fetch ${String(value.url).replace(/^[a-z]+:\/\//, "").split("/")[0]}`;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(String(tool ?? ""));
  if (mcp) return `Use ${mcp[1]}: ${mcp[2]}`;
  return tool ? `Use ${tool}` : null;
}

/** Why a blocked agent waits, in at most LINE_MAX characters: signed out when its own report says
 *  so (OSC 7501 kind auth); else from the ask Herdr's hook holds (req: Claude's
 *  PermissionRequest), else the tool call its log left open: a plan, its question tool (the
 *  question itself, cut to fit), any other tool (what the permission is for); else what its
 *  report says (msg: Claude's "approve Bash: npm test"). */
export function askReason(input: { task: Json; address?: string; req?: Json | null; kind?: string | null; msg?: string | null; home?: string }): string {
  const { task } = input;
  if (input.kind === "auth") return REASONS.signed_out;
  const req = input.req && typeof input.req === "object" ? input.req : null;
  let tool: string | null = req?.tool_name ?? null;
  let value: Json = req?.tool_input && typeof req.tool_input === "object" ? req.tool_input : {};
  if (!tool) {
    const done = new Set<string>();
    let pending: Json | null = null;
    for (const entry of logTail(agentLog(task, input.address), 131_072)) {
      const content = ["assistant", "user"].includes(entry.type) && !entry.isSidechain ? entry.message?.content : null;
      for (const part of Array.isArray(content) ? content : []) {
        if (part && typeof part === "object" && part.type === "tool_result") done.add(part.tool_use_id);
        else if (part && typeof part === "object" && part.type === "tool_use") pending = part;
      }
      const payload = entry.payload ?? {};
      if (entry.type === "response_item" && ["function_call", "custom_tool_call"].includes(payload.type)) {
        let args: unknown = {};
        try { args = JSON.parse(payload.arguments || "{}"); } catch { args = {}; }
        pending = { id: payload.call_id, name: payload.name, input: args && typeof args === "object" && !Array.isArray(args) ? args : {} };
      } else if (entry.type === "response_item" && ["function_call_output", "custom_tool_call_output"].includes(payload.type)) {
        done.add(payload.call_id);
      } else if (entry.type === "message" && entry.message?.role === "assistant" && Array.isArray(entry.message.content)) {
        for (const part of entry.message.content) {
          if (part && typeof part === "object" && part.type === "toolCall") {
            pending = { id: part.id, name: part.name, input: part.arguments && typeof part.arguments === "object" ? part.arguments : {} };
          }
        }
      } else if (entry.type === "message" && entry.message?.role === "toolResult") {
        done.add(entry.message.toolCallId);
      }
    }
    if (pending && !done.has(pending.id)) {
      tool = pending.name ?? null;
      value = pending.input && typeof pending.input === "object" ? pending.input : {};
    }
  }
  if (tool === "ExitPlanMode") return REASONS.plan;
  if (String(tool ?? "").toLowerCase() === "ask") return REASONS.question;
  if (tool === "AskUserQuestion" || tool === "request_user_input") {
    const questions = Array.isArray(value.questions) ? value.questions : [];
    const question = questions[0] && typeof questions[0] === "object" ? questions[0].question : null;
    return question ? fit(question) : REASONS.question;
  }
  if (tool) {
    const words = permissionWords(tool, value, req?.cwd ?? (task.worktree || task.folder), input.home ?? "");
    return words ? fit(words) : REASONS.permission;
  }
  if (input.kind === "permission") {
    const approve = /^approve\s+(\S+?):\s*(.+)$/i.exec(String(input.msg ?? "").trim());
    if (approve) return fit((({ Bash: "Run: ", WebFetch: "Fetch " } as Record<string, string>)[approve[1]] ?? `${approve[1]} `) + approve[2]);
    return REASONS.permission;
  }
  return lastQuestion(task, input.address) ?? REASONS.question;
}

// ---- its own work in the background ---------------------------------------------------------
// An agent that ended its turn with its own work still running is not waiting on the person:
// Claude Code's background shells, Monitors and background agents (their start has an id, a
// <task-notification> with a status ends it), Codex's background terminals (a process left running
// with a session id, until an output says it exited). Or it said so: its status line, set this
// turn and still fresh, says it waits on CI, a check, a review or a background job, and no
// background job of its ended since. It asks the person something all the same: Needs you.

const BG_LOG_BYTES = 64 * 1_048_576; // a first look at a log reads at most this much of its end
// A tool call (Claude Code's log line, compact JSON) and its result; one open longer than
// FG_MAX_MS (a foreground command times out at 10 minutes) no longer counts as running.
const TOOL_USE = /"type":\s*"tool_use",\s*"id":\s*"([^"]+)",\s*"name":\s*"([^"]+)"/g;
const TOOL_DONE = /"tool_use_id":\s*"([^"]+)"/g;
const TIMESTAMP = /"timestamp":\s*"([^"]+)"/;
const SIDECHAIN = /"isSidechain":\s*true/;
const FG_MAX_MS = 15 * 60_000;
// Only lines with one of these are parsed: a log's screenshots are megabytes of lines that aren't.
const BG_HINTS = ["<task-notification>", "task_id", "backgroundTaskId", "timeoutMs", "isAsync", "in background with ID",
  "Monitor started", "Async agent launched", "session_id", "session ID"];
const BG_MAX_MS = 3 * 3_600_000; // a background job started longer ago than this no longer counts
const BG_STARTED = /Command running in background with ID: (\w+)|Monitor started \(task (\w+)|Async agent launched[\s\S]*?agentId: (\w+)/;
const BG_ENDED = /<task-id>(\w+)<\/task-id>(?:(?!<\/task-notification>)[\s\S])*?<status>(\w+)<\/status>/g;
const CODEX_RUNNING = /Process running with session ID (\d+)/g;
const CODEX_OBJECT = /\{[^{}]*"session_id"\s*:\s*(\d+)[^{}]*\}/g;
const CODEX_EXITED = /"exit_code"\s*:|Process exited with code/;
const WAITS_ON = /\b(wait\w*|watch\w*|polling)\b.*\b(ci|checks?|reviews?|reviewer|build|tests?|background|jobs?|deploy\w*|release|github|pipeline|actions?|run|workflow)\b|\breviewing\b/i;
const WAITS_ON_PERSON = /\b(you|your|yours|person|human|answer|reply|approv\w*|decid\w*|decision|confirm\w*|ok|okay|input|accept\w*|sign(?:ed)?[- ]?in|login|a go|go-ahead)\b/i;

type Seen = { ino: number; offset: number; running: Record<string, number>; ended: number; calls: Record<string, string>; cut?: boolean; open: Record<string, [string, number]> };
const bgCache = new Map<string, Seen>();

const ms = (stamp: unknown): number | null => {
  const at = Date.parse(String(stamp ?? "").replace("Z", "+00:00"));
  return Number.isNaN(at) ? null : at;
};

/** A tool result's or output's words, whatever its shape. */
const textOf = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("\n");
  if (value && typeof value === "object") {
    const record = value as Json;
    return textOf("text" in record ? record.text : record.content);
  }
  return "";
};

/** backgroundJobs()'s reading of new lines, into seen. Tool calls open and done are read off the
 *  raw line (an image's result is megabytes of JSON). */
function bgScan(lines: string[], seen: Seen, now: number): void {
  for (const raw of lines) {
    // Claude Code keeps a copy of each request it sends (api-request-blob): every call and result
    // so far again, never news of one.
    if (raw.slice(0, 200).includes('"api-request')) continue;
    if (raw.includes('"tool_use"') && !SIDECHAIN.test(raw)) {
      const stamp = TIMESTAMP.exec(raw);
      const at = (stamp ? ms(stamp[1]) : null) ?? now;
      for (const match of raw.matchAll(TOOL_USE)) seen.open[match[1]] = [match[2], at];
    }
    if (raw.includes('"tool_use_id"')) {
      for (const match of raw.matchAll(TOOL_DONE)) delete seen.open[match[1]];
    }
    if (!BG_HINTS.some((hint) => raw.includes(hint))) continue;
    let entry: Json;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const at = ms(entry.timestamp) ?? now;
    // Claude Code: ended by its notice (in the queue, an attachment or a user line), or stopped;
    // omp/pi's user lines are `type: "message"` with role user, which fromPerson filters as
    // injected context; an assistant or toolResult message is not the notice.
    if (raw.includes("<task-notification>") && (["queue-operation", "attachment"].includes(entry.type)
      || fromPerson(entry) !== null || (entry.type === "message" && entry.message?.role === "user"))) {
      for (const match of raw.matchAll(BG_ENDED)) {
        delete seen.running[match[1]];
        seen.ended = Math.max(seen.ended, at);
      }
    }
    const result = entry.toolUseResult;
    if (result && typeof result === "object" && result.task_id && String(result.message ?? "").toLowerCase().includes("stopped")) {
      delete seen.running[String(result.task_id)];
      seen.ended = Math.max(seen.ended, at);
    }
    if (entry.type === "user" && raw.includes('"tool_result"') && !entry.isSidechain) {
      const ids: unknown[] = [];
      if (result && typeof result === "object") {
        ids.push(result.backgroundTaskId ?? (result.timeoutMs !== null && result.timeoutMs !== undefined ? result.taskId : null) ?? (result.isAsync ? result.agentId : null));
      }
      for (const part of entry.message?.content ?? []) {
        if (!part || typeof part !== "object" || part.type !== "tool_result") continue;
        const started = BG_STARTED.exec(textOf(part.content).trim());
        if (started) ids.push(started.slice(1).find((group) => group));
      }
      for (const id of ids.filter(Boolean)) if (!(String(id) in seen.running)) seen.running[String(id)] = at;
    }
    // Codex: a process left running has a session id until an output says it exited.
    const payload = entry.payload ?? {};
    if (entry.type === "response_item" && ["function_call", "custom_tool_call"].includes(payload.type)) {
      seen.calls[payload.call_id] = String(payload.arguments ?? payload.input ?? "");
    } else if (entry.type === "response_item" && ["function_call_output", "custom_tool_call_output"].includes(payload.type)) {
      const text = textOf(payload.output);
      for (const match of text.matchAll(CODEX_RUNNING)) if (!(`codex:${match[1]}` in seen.running)) seen.running[`codex:${match[1]}`] = at;
      for (const match of text.matchAll(CODEX_OBJECT)) {
        if (CODEX_EXITED.test(match[0])) {
          if (`codex:${match[1]}` in seen.running) { delete seen.running[`codex:${match[1]}`]; seen.ended = Math.max(seen.ended, at); }
        } else if (!(`codex:${match[1]}` in seen.running)) {
          seen.running[`codex:${match[1]}`] = at;
        }
      }
      // write_stdin to a session whose output says it exited
      const sids = new Set([...String(seen.calls[payload.call_id] ?? "").matchAll(/session_id\W{0,4}(\d+)/g)].map((match) => match[1]));
      if (sids.size === 1 && CODEX_EXITED.test(text) && !CODEX_OBJECT.test(text)) {
        const sid = [...sids][0];
        if (`codex:${sid}` in seen.running) { delete seen.running[`codex:${sid}`]; seen.ended = Math.max(seen.ended, at); }
      }
    }
  }
}

/** (running, lastEnded): its agent's background jobs still running by its session log ({id:
 *  started ms}), and when the last one ended (ms, or 0). Read as the log grows: only what was
 *  added since the last look, so a job started before megabytes of screenshots still counts. */
export function backgroundJobs(log: string | null | undefined, now: number): [Record<string, number>, number] {
  let size: number;
  let ino: number;
  try {
    const stat = statSync(String(log));
    size = stat.size;
    ino = stat.ino;
  } catch {
    return [{}, 0];
  }
  let seen = bgCache.get(String(log));
  if (!seen || seen.ino !== ino || size < seen.offset) {
    seen = { ino, offset: Math.max(0, size - BG_LOG_BYTES), running: {}, ended: 0, calls: {}, cut: true, open: {} };
    bgCache.set(String(log), seen);
  }
  if (size > seen.offset) {
    let chunk = "";
    try {
      const handle = openSync(String(log), "r");
      try {
        const buffer = Buffer.alloc(size - seen.offset);
        readSync(handle, buffer, 0, buffer.length, seen.offset);
        chunk = buffer.toString("utf8");
      } finally { closeSync(handle); }
    } catch { chunk = ""; }
    if (seen.cut && seen.offset) {
      const newline = chunk.indexOf("\n"); // a first line cut in half is left out
      seen.offset += newline >= 0 ? newline + 1 : 0;
      chunk = newline >= 0 ? chunk.slice(newline + 1) : "";
    }
    delete seen.cut;
    const end = chunk.lastIndexOf("\n") + 1; // a last line still being written waits for its end
    seen.offset += end;
    bgScan(chunk.slice(0, end).split("\n"), seen, now);
  }
  const running: Record<string, number> = {};
  for (const [id, at] of Object.entries(seen.running)) if (now - at < BG_MAX_MS) running[id] = at;
  return [running, seen.ended];
}

/** The tool call its agent (Claude Code) has open in its log's main thread, started under
 *  FG_MAX_MS ago: (name, started ms), or null. A question tool or a plan is no work of its own. */
export function openTool(log: string | null | undefined, now: number): [string, number] | null {
  backgroundJobs(log, now);
  const seen = bgCache.get(String(log));
  if (!seen) return null;
  for (const [id, [, at]] of Object.entries(seen.open)) if (now - at >= FG_MAX_MS) delete seen.open[id];
  const mine = Object.values(seen.open).filter(([name]) => !["AskUserQuestion", "ExitPlanMode"].includes(name));
  return mine.length > 0 ? mine.reduce((best, item) => (item[1] > best[1] ? item : best)) : null;
}

/** Its status line, set this turn by the agent itself and still fresh, says it waits on CI, a
 *  check, a review or a background job, and no background job of its ended since. */
function waitsOnOwn(task: Json, address: string | undefined, ended: number, now: number): boolean {
  const progress = task.progress ?? {};
  const said = progress.set || progress.at || 0;
  if (progress.by || !said || said < ended || !ownLine(task, address)) return false;
  const left = typeof progress.left === "number" ? progress.left : 0;
  if (now - said >= Math.max(30 * 60_000, left)) return false;
  const text = String(progress.text ?? "");
  return WAITS_ON.test(text) && !WAITS_ON_PERSON.test(text);
}

/** Its quiet agent is on its own work, and its last message asks the person nothing. A helper of
 *  its own at work (its reviewer) counts too. */
export function ownWork(input: { task: Json; live: Json[]; helpers?: Json[]; home?: string; now: number }): boolean {
  const { task, now } = input;
  const helpers = input.helpers ?? [];
  for (const agent of input.live) {
    if (agent.labels?.[LABELS.role] === "reviewer" || statusWord(agent) === "blocked") continue;
    const address = String(agent.address ?? "");
    const key = agent.labels?.[LABELS.task];
    if (key && helpers.some((helper) => parentOf(helper) === address && ["working", "blocked"].includes(statusWord(helper) ?? ""))) {
      if (!lastQuestion(task, address)) return true;
      continue;
    }
    const log = agentLog(task, address) || agentLog(task);
    const [jobs, ended] = log ? backgroundJobs(log, now) : [{}, 0];
    if ((Object.keys(jobs).length > 0 || waitsOnOwn(task, address, ended, now)) && !lastQuestion(task, address)) return true;
    // Mid-turn, a long command of its own still running in the foreground: Herdr can read Claude
    // Code idle then. Unless a permission for it waits on the person (the chat's hook holds it).
    if (log && openTool(log, now) && !heldAsk(input.home ?? "", address)) return true;
  }
  return false;
}

// ---- the reader the status projection takes ---------------------------------------------------

/** What a task's status needs read from its agents' logs and Herdr's held asks. */
export function logReader(input: { task: Json; now: number; home: string; helpers?: Json[] }): StatusReader {
  const { task, home } = input;
  return {
    askReason: (agent) => {
      const status = agent.status && typeof agent.status === "object" ? agent.status : {};
      const address = String(agent.address ?? "");
      return ownLine(task, address)
        ?? askReason({ task, address, req: heldAsk(home, address), kind: status.kind ?? null, msg: status.msg ?? null, home });
    },
    ownWork: (live) => ownWork({ task, live, ...(input.helpers ? { helpers: input.helpers } : {}), home, now: input.now }),
    ownLine: (address) => ownLine(task, address),
    lastWords: (address) => lastWords(task, address),
  };
}
