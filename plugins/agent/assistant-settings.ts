// What a space's Assistant knows of the person's settings: its session gets the block at every
// start, resume, compaction and handoff (collie-chat's SessionStart hook asks `_session-note`); a
// running one gets one hidden notice line per setting that changed for its space, several at once
// in one message, never for a save that changed nothing there. IO only; the block is the kernel's.

import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { block, digest, LABEL, notice, NOTICE_END, parseLabel, rows, type Json, type Row } from "../../kernel/assistant-settings.ts";
import { LABELS } from "../../kernel/labels.ts";
import { GUIDE, LABEL as REACTIONS_LABEL, OFF, reactionsOn } from "../../kernel/reactions.ts";
import { autopilotOf } from "../autopilot/state.ts";
import { coordinators, isCoordinator } from "../herdr/launch.ts";
import { settingsPath } from "../state/files.ts";
import type { StoreRoot } from "../task/store.ts";
import { agentNote, spaceOf } from "./reactions.ts";
import { newsSend } from "./news.ts";
import type { ScreenReader } from "./screen.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";

const EVERY_MS = 60_000; // looked at again this often (Autopilot's switch is in its own file), and at once when the settings file changes

const settingsRows = (input: { root: StoreRoot; space: string | null; d: Json; now: number }): Row[] =>
  rows({ space: input.space, d: input.d, auto: autopilotOf({ root: input.root, space: input.space, cfg: input.d, now: input.now }) });

/** What an agent's new session is told: its settings block and the Reactions guide for an
 *  Assistant (when and how with them on, never with them off); any other agent only the Reactions
 *  words. Notes on its terminal what it was told; "" outside Herdr. */
export async function sessionNote(input: {
  terminal: string; root: StoreRoot; d: Json; now: number; run: RuntimeRunner;
}): Promise<string> {
  if (!input.terminal) return "";
  const terminal = JSON.parse(await input.run("hc", ["get", input.terminal, "--json"]).catch(() => "null") || "null");
  if (!terminal) return "";
  if (!isCoordinator(terminal)) return agentNote({ terminal: input.terminal, agent: terminal, d: input.d, run: input.run });
  const rs = settingsRows({ root: input.root, space: spaceOf(terminal, input.d), d: input.d, now: input.now });
  const on = rs.find((row) => row.key === "reactions")!.value === "on";
  await input.run("hc", ["label", input.terminal, `${LABEL}=${digest(rs)}`]).catch(() => null);
  await input.run("hc", ["label", input.terminal, `${REACTIONS_LABEL}=${on ? "on" : "off"}`]).catch(() => null);
  return `${block(rs)}\n${on ? GUIDE : OFF}`;
}

/** Tells each live Assistant here what changed in its settings since it was last told (its
 *  label), in one message. One without the label (started before this) gets the whole block once
 *  it has had a turn. quiet: the news pass's {address: {turn, at}}, so a no-reply to this leaves a
 *  read chat read. */
export async function settingsPass(input: {
  report: Json; quiet: Json; now: number; run: RuntimeRunner; home: string; root: StoreRoot; d: Json; screen?: ScreenReader;
}): Promise<void> {
  const path = join(input.root.dir, ".assistant-settings.json");
  let mtime = 0;
  try { mtime = statSync(settingsPath()).mtimeMs; } catch { mtime = 0; }
  let state: Json = {};
  try { state = JSON.parse(readFileSync(path, "utf8")); } catch { state = {}; }
  if (state.mtime === mtime && input.now - (state.at || 0) < EVERY_MS) return;
  try {
    writeFileSync(`${path}.tmp`, JSON.stringify({ mtime, at: input.now }));
    renameSync(`${path}.tmp`, path);
  } catch { /* read-only */ }

  for (const address of await coordinators(input.run)) {
    const terminal = JSON.parse(await input.run("hc", ["get", address, "--json"]).catch(() => "null") || "null") ?? {};
    if (terminal.state !== "live" || !isCoordinator(terminal)) continue;
    const labels = terminal.labels ?? {};
    const rs = settingsRows({ root: input.root, space: spaceOf(terminal, input.d), d: input.d, now: input.now });
    const had = parseLabel(labels[LABEL]);
    const nowDigest = parseLabel(digest(rs))!;
    if (had && JSON.stringify(had) === JSON.stringify(nowDigest)) continue;
    let text: string;
    let changed: { key: string }[];
    if (!had) {
      if (!terminal.turn) continue; // just started: its hook is about to tell it
      // started before Assistants were told their settings: the whole block, once
      const on = rs.find((row) => row.key === "reactions")!.value === "on";
      const guide = on && labels[REACTIONS_LABEL] !== "on" ? GUIDE : "";
      text = `<herdr-setting name="all">${block(rs)}${guide ? `\n${guide}` : ""} ${NOTICE_END}</herdr-setting>`;
      changed = [{ key: "all" }];
    } else {
      changed = rs.filter((row) => had[row.key] !== nowDigest[row.key]);
      if (changed.length === 0) { // a line no longer said: just note it
        await input.run("hc", ["label", address, `${LABEL}=${digest(rs)}`]).catch(() => null);
        continue;
      }
      text = notice(changed);
    }
    const sent = await newsSend({
      run: input.run, address, text, now: input.now, home: input.home,
      ...(input.screen ? { screen: input.screen } : {}),
    });
    if (!sent) continue; // busy with the person: next time
    await input.run("hc", ["label", address, `${LABEL}=${digest(rs)}`]).catch(() => null);
    const on = rs.find((row) => row.key === "reactions")!.value;
    await input.run("hc", ["label", address, `${REACTIONS_LABEL}=${on}`]).catch(() => null);
    (input.report.settings ??= []).push({ to: address, changed: changed.map((row) => row.key) });
    if (String(labels[LABELS.chatRead]) === String(terminal.turn) && !(address in input.quiet)) {
      input.quiet[address] = { turn: terminal.turn, at: input.now };
    }
  }
}
