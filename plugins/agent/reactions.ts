// Reactions on the wire: what a new session of an agent that isn't an Assistant is taught, and
// what a running one is told once when the setting changes for its space. IO only.

import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LABELS } from "../../kernel/labels.ts";
import { AGENT_NOTE, feedbackOn, GUIDE, LABEL, OFF, reactionsOn, scopeOf, told } from "../../kernel/reactions.ts";
import { bare } from "../../kernel/settings.ts";
import { settingsPath } from "../state/files.ts";
import { isCoordinator } from "../herdr/launch.ts";
import { newsSend } from "./news.ts";
import type { ScreenReader } from "./screen.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";
import type { Json } from "./provider.ts";

const EVERY_MS = 60_000; // looked at again this often, and at once when the settings file changes

/** The space an agent works for: its terminal's label (an Assistant's, a task's), else the space
 *  whose folder holds its folder (a plain agent tab), else null (Everywhere's). */
export function spaceOf(terminal: Json | null | undefined, d: Json): string | null {
  const labels = terminal?.labels ?? {};
  for (const key of [LABELS.space, LABELS.coordinatorSpace, LABELS.taskSpace]) {
    if (labels[key]) return String(labels[key]);
  }
  if (!terminal?.cwd) return null;
  const cwd = realpathSync(String(terminal.cwd));
  let best: [string, number] | null = null;
  for (const [id, value] of Object.entries(d.spaces ?? {})) {
    const folder = (value as Json)?.folder ? realpathSync(String((value as Json).folder).replace(/^~/, homedir())) : "";
    if (folder && (cwd === folder || cwd.startsWith(`${folder.replace(/\/+$/, "")}/`)) && (best === null || folder.length > best[1])) {
      best = [bare(id), folder.length];
    }
  }
  return best ? best[0] : null;
}

/** What a new session of an agent that isn't an Assistant (a task worker, an automation's run, an
 *  agent tab) is told: when and how with Reactions on in its space, never with them off. */
export async function agentNote(input: { terminal: string; agent: Json; d: Json; run: RuntimeRunner }): Promise<string> {
  const space = spaceOf(input.agent, input.d);
  const on = reactionsOn(space, input.d);
  await input.run("hc", ["label", input.terminal, `${LABEL}=${on ? "on" : "off"}`]).catch(() => null);
  return (on ? GUIDE : OFF) + (feedbackOn(space, input.d) ? `\n${AGENT_NOTE}` : "");
}

/** The live agents here its hook taught (labelled), Assistants left out: theirs is the settings pass. */
export async function agents(run: RuntimeRunner): Promise<string[]> {
  const found: string[] = [];
  for (const value of ["on", "off"]) {
    const listed = JSON.parse(await run("hc", ["ls", "--label", `${LABEL}=${value}`, "--json"]).catch(() => "{}") || "{}").terminals ?? [];
    for (const terminal of listed) {
      if (terminal.state === "live" && !String(terminal.address).includes("/")) found.push(String(terminal.address));
    }
  }
  return [...new Set(found)];
}

/** Whether this look is due: at once when the settings file changed, else every EVERY_MS. Writes
 *  the state file when it is. */
function looked(input: { path: string; now: number; settings: string }): boolean {
  let mtime = 0;
  try { mtime = statSync(input.settings).mtimeMs; } catch { mtime = 0; }
  let state: Json = {};
  try { state = JSON.parse(readFileSync(input.path, "utf8")); } catch { state = {}; }
  if (state.mtime === mtime && input.now - (state.at || 0) < EVERY_MS) return false;
  try {
    writeFileSync(`${input.path}.tmp`, JSON.stringify({ mtime, at: input.now }));
    renameSync(`${input.path}.tmp`, input.path);
  } catch { /* read-only */ }
  return true;
}

/** Tells each live agent here that isn't an Assistant once when Reactions changed for its space
 *  since it was last taught (its label). One started before this (no label) isn't told: its next
 *  start teaches it. quiet: the news pass's {address: {turn, at}}, so a no-reply leaves a read
 *  chat read. */
export async function reactionsPass(input: {
  report: Json; quiet: Json; now: number; run: RuntimeRunner; home: string; root: { dir: string }; d: Json; screen?: ScreenReader;
}): Promise<void> {
  if (!looked({ path: join(input.root.dir, ".reactions.json"), now: input.now, settings: settingsPath() })) return;
  for (const address of await agents(input.run)) {
    const terminal = JSON.parse(await input.run("hc", ["get", address, "--json"]).catch(() => "null") || "null") ?? {};
    if (terminal.state !== "live" || isCoordinator(terminal)) continue;
    const labels = terminal.labels ?? {};
    const space = spaceOf(terminal, input.d);
    const want = reactionsOn(space, input.d) ? "on" : "off";
    if (labels[LABEL] === want) continue;
    const sent = await newsSend({
      run: input.run, address, text: told(want === "on", scopeOf(space, input.d)), now: input.now, home: input.home,
      ...(input.screen ? { screen: input.screen } : {}),
    });
    if (!sent) continue; // busy with the person: next time
    await input.run("hc", ["label", address, `${LABEL}=${want}`]).catch(() => null);
    (input.report.reactions ??= []).push({ to: address, now: want });
    if (String(labels[LABELS.chatRead]) === String(terminal.turn) && !(address in input.quiet)) {
      input.quiet[address] = { turn: terminal.turn, at: input.now };
    }
  }
}
