// News on its way to an agent: typed in and sent at once mid-turn (never as a message from this
// terminal), read back so an answer of <no-reply> leaves it read, and held while the person is
// writing to that agent. IO only.

import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { LABELS } from "../../kernel/labels.ts";
import { NEWS_KEEP_MS } from "../../kernel/news.ts";
import { statusWord } from "../../kernel/task-status.ts";
import { withLock } from "../task/store.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";
import { agentLog, logTail } from "./log.ts";
import { fromPerson, said, type Json } from "./provider.ts";
import { typing, type ScreenReader } from "./screen.ts";
import { sessionOf } from "../herdr/sessions.ts";

const NO_REPLY = /^\s*(?:<hc\s+no-reply\b[^>]*\/>|<\/?no-reply\b[^\n]*)\s*$/;
const QUIET_KEEP_MS = 30 * 60_000;
const NEWSLOG_KEEP = 300;

/** When its agent last did something: its session log written, its status changed, a report. */
export function activity(task: Json, live: Json[], now: number): number {
  const times = [task.started_at || 0, (task.agents?.at(-1) ?? {}).at || 0, (task.progress ?? {}).at || 0];
  for (const agent of live) times.push(agent.status_ms || 0);
  const log = agentLog(task);
  try {
    if (log) times.push(Math.floor(statSync(log).mtimeMs));
  } catch { /* no log to read */ }
  return Math.max(...times);
}

/** Delivers news as the chat delivers the person's words: typed in, sent at once mid-turn (for
 *  Claude Code its "send now", Ctrl+Enter). False when it can't take it now (a dialog of its own
 *  is open, or the person is writing to it): tried again next time. check=false: typing() was
 *  just asked. */
export async function newsSend(input: {
  run: RuntimeRunner; address: string; text: string; now: number; home: string; check?: boolean; terminal?: Json | null;
  screen?: ScreenReader;
}): Promise<boolean> {
  const { run, address } = input;
  const screen = input.screen ? { screen: input.screen } : {};
  if (input.check !== false && await typing({ run, address, ...(input.terminal ? { terminal: input.terminal } : {}), now: input.now, ...screen })) return false;
  try {
    await run("hc", ["send", address, input.text], { unset: ["HC_TERMINAL_ID"] });
  } catch {
    return false;
  }
  const terminal = JSON.parse(await run("hc", ["get", address, "--json"]).catch(() => "null") || "null");
  if ((terminal?.labels?.[LABELS.agent] ?? "claude") === "claude" && statusWord(terminal) === "working") {
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(i ? 300 : 150);
      const screen = await run("hc", ["read", address, "--lines", "40"]).catch(() => "");
      if (/ctrl\+enter to send now/i.test(screen)) {
        await run("hc", ["keys", address, "ctrl+enter"]).catch(() => null);
        break;
      }
    }
  }
  return true;
}

/** Unread is a new turn of the Assistant's (Collie's chat reads the label). News it answered only
 *  with <no-reply> shows nothing, so it isn't new: an Assistant read before the news is read
 *  after it too. quiet = {address: {turn, at}}, the ones told while read; done ones leave it. */
export async function newsRead(input: { quiet: Json; run: RuntimeRunner; home: string; now: number }): Promise<void> {
  const { quiet, run, home, now } = input;
  for (const [address, held] of Object.entries(quiet)) {
    const terminal = JSON.parse(await run("hc", ["get", address, "--json"]).catch(() => "null") || "null") ?? {};
    if (terminal.state !== "live" || now - held.at > QUIET_KEEP_MS) {
      delete quiet[address];
      continue;
    }
    if (statusWord(terminal) === "working" || (terminal.turn || 0) <= (held.turn || 0)) continue;
    delete quiet[address];
    if (String(terminal.labels?.[LABELS.chatRead]) !== String(held.turn)) continue; // read since, or changed by someone else
    const pid = terminal.foreground?.pid;
    const log = pid ? sessionOf(pid, home)?.log ?? null : null;
    for (const entry of [...logTail(log, 65_536)].reverse()) {
      if (fromPerson(entry) !== null) break;
      const text = said(entry);
      if (text === null || !text) continue;
      if (text.split("\n").filter((line) => line.trim()).every((line) => NO_REPLY.test(line))) {
        await run("hc", ["label", address, `${LABELS.chatRead}=${terminal.turn}`]).catch(() => null);
      }
      break;
    }
  }
}

/** The held messages under their lock (the scheduler and an agent's command may both write it). */
export function heldMessages<T>(path: string, body: (held: Json) => T | Promise<T>): Promise<T> {
  return withLock(path, async () => {
    let held: Json = {};
    try { held = JSON.parse(readFileSync(path, "utf8")); } catch { held = {}; }
    const out = body(held);
    try {
      writeFileSync(`${path}.tmp`, JSON.stringify(held));
      renameSync(`${path}.tmp`, path);
    } catch { /* read-only */ }
    return out;
  });
}

/** Keeps a message for an agent the person is writing to; heldPass sends it once they've stopped.
 *  how: "send" (a plain hc send, as an agent's message) or "news" (newsSend). */
export async function hold(path: string, address: string, text: string, how: "send" | "news", now: number): Promise<void> {
  await heldMessages(path, (held) => {
    (held[address] ??= []).push({ text, how, at: now });
  });
}

/** Sends it now, or holds it while the person is writing to that agent. "sent", "held", or null
 *  when it couldn't go (herdr refused it). */
export async function sendOrHold(input: {
  path: string; run: RuntimeRunner; address: string; text: string; how?: "send" | "news"; now: number; home: string;
  screen?: ScreenReader;
}): Promise<"sent" | "held" | null> {
  const how = input.how ?? "send";
  const screen = input.screen ? { screen: input.screen } : {};
  if (await typing({ run: input.run, address: input.address, now: input.now, ...screen })) {
    await hold(input.path, input.address, input.text, how, input.now);
    return "held";
  }
  if (how === "news") return await newsSend({ ...input, how: undefined, check: false }) ? "sent" : null;
  try {
    await input.run("hc", ["send", input.address, input.text]);
    return "sent";
  } catch {
    return null;
  }
}

/** Sends what was held for agents the person no longer writes to, one message per agent and kind.
 *  Dropped once its agent has ended, or after NEWS_KEEP_MS. */
export async function heldPass(input: {
  path: string; run: RuntimeRunner; home: string; now: number; report: Json; screen?: ScreenReader;
}): Promise<void> {
  let held: Json = {};
  try { held = JSON.parse(readFileSync(input.path, "utf8")); } catch { return; }
  const entries = Object.entries(held);
  if (entries.length === 0) return;
  await heldMessages(input.path, async (current) => {
    for (const [address, items] of Object.entries(current)) {
      const kept = items.filter((item: Json) => input.now - (item.at || 0) < NEWS_KEEP_MS);
      items.length = 0;
      items.push(...kept);
      const terminal = items.length > 0 ? JSON.parse(await input.run("hc", ["get", address, "--json"]).catch(() => "null") || "null") : null;
      if (!terminal || terminal.state !== "live") {
        delete current[address];
        continue;
      }
      if (await typing({ run: input.run, address, terminal, now: input.now, ...(input.screen ? { screen: input.screen } : {}) })) continue;
      for (const how of ["news", "send"] as const) {
        const batch = items.filter((item: Json) => (item.how ?? "send") === how);
        if (batch.length === 0) continue;
        const text = batch.map((item: Json) => item.text).join("\n\n");
        const ok = how === "news"
          ? await newsSend({ run: input.run, address, text, now: input.now, home: input.home, check: false })
          : await input.run("hc", ["send", address, text]).then(() => true, () => false);
        if (ok) {
          const sent = new Set(batch);
          const rest = items.filter((item: Json) => !sent.has(item));
          items.length = 0;
          items.push(...rest);
          (input.report.held ??= []).push({ to: address, messages: batch.length });
        }
      }
      if (items.length === 0) delete current[address];
    }
  });
}

/** newsPass's sent batches go here too (at most NEWSLOG_KEEP lines): the main machine's home
 *  Assistant reads every machine's. */
export function logNews(path: string, entries: Json[]): void {
  let log: Json[] = [];
  try { log = JSON.parse(readFileSync(path, "utf8")); } catch { log = []; }
  if (!Array.isArray(log)) log = [];
  const kept = [...log, ...entries].slice(-NEWSLOG_KEEP);
  try {
    writeFileSync(`${path}.tmp`, JSON.stringify(kept));
    renameSync(`${path}.tmp`, path);
  } catch { /* read-only */ }
}
