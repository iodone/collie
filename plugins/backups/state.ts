// Backups of every machine's spaces: Herdr keeps each machine's spaces, tabs and splits in that
// machine's herdr-core (docs.json, its "herdr-app" document) with no history, and the sidebar's
// sections and icons are pruned when their spaces go. So every 10 minutes a round saves, where
// the window lives, each connected machine's document and live terminals, and the sidebar's own
// state. A round that finds nothing changed saves nothing. IO only.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeRunner } from "../runtime/runner.ts";
import type { Sh } from "../machines/reach.ts";

export const BACKUP_EVERY_MS = 10 * 60_000;
export const BACKUP_KEEP = 48;
export const THIS = "this-computer";
/** The sidebar's state in shared.json: the space icons Collie keeps, space colors and the Assistant slots. */
export const SIDEBAR_KEYS = ["collie.spaceIcons", "space.colors", "coordinator.slots"];
/** What a terminal was, enough to start it again (its status and turn change all the time). */
export const TERMINAL_KEYS = ["address", "name", "agent", "template", "cwd", "parent", "state"];
const MARK = "--herdr-backup--";
/** On a machine: its docs.json, the mark, its live terminals. */
const STATE_SCRIPT = 'PATH="$HOME/.local/bin:$PATH"; cat "${XDG_STATE_HOME:-$HOME/.local/state}/herdr-core/default/docs.json"'
  + ` && echo && echo ${MARK} && hc ls --json`;
const NAME = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/;

export type Json = Record<string, any>;

/** A machine's herdr-app document and live terminals ({doc, version, terminals}), or {error}. */
export async function machineState(machine: string | null, sh: Sh): Promise<Json> {
  const argv = machine === null ? ["sh", "-c", STATE_SCRIPT] : ["hc", "exec", "--on", machine, "--", "sh", "-c", STATE_SCRIPT];
  const answer = await sh(argv, { timeout: 60 });
  if (answer.timedOut) return { error: "timed out" };
  const at = answer.out.indexOf(`\n${MARK}\n`);
  const docs = at >= 0 ? answer.out.slice(0, at) : answer.out;
  const live = at >= 0 ? answer.out.slice(at + MARK.length + 2) : "";
  let doc: Json;
  try {
    doc = JSON.parse(docs)?.["herdr-app"] ?? {};
  } catch {
    return { error: (answer.err.trim() || "no docs.json").slice(0, 300) };
  }
  let terminals: Json[] = [];
  try { terminals = JSON.parse(live)?.terminals ?? []; } catch { terminals = []; }
  // This machine's hc also lists other machines' terminals (vm/t3): only its own.
  return {
    doc: doc.value, version: doc.version,
    terminals: terminals.filter((terminal) => !String(terminal.address ?? "").includes("/"))
      .map((terminal) => Object.fromEntries(TERMINAL_KEYS.filter((key) => key in terminal).map((key) => [key, terminal[key]]))),
  };
}

/** Everything one backup holds: {file name: content}. */
export async function backupNow(input: { run: RuntimeRunner; sh: Sh; appHome: string }): Promise<Record<string, Json>> {
  const machines = JSON.parse(await input.run("hc", ["machine", "ls", "--json"]).catch(() => "{}") || "{}").machines ?? [];
  const names: (string | null)[] = [null, ...machines.filter((machine: Json) => machine.state === "connected" && !machine.temporary).map((machine: Json) => machine.name)];
  // All at once: a slow machine holds up the round by its own timeout only.
  const states = await Promise.all(names.map((name) => machineState(name, input.sh)));
  const out: Record<string, Json> = {};
  names.forEach((name, index) => { out[`${name ?? THIS}.json`] = { machine: name, ...states[index] }; });
  let shared: Json = {};
  try { shared = JSON.parse(readFileSync(join(input.appHome, "shared.json"), "utf8")); } catch { shared = {}; }
  out["sidebar.json"] = Object.fromEntries(SIDEBAR_KEYS.map((key) => [key, shared[key] ?? null]));
  return out;
}

/** The backups saved so far, oldest first. */
export function backups(appHome: string): string[] {
  const dir = join(appHome, "data", "backups");
  try {
    return readdirSync(dir).filter((name) => NAME.test(name) && statSync(join(dir, name)).isDirectory()).sort();
  } catch {
    return [];
  }
}

/** Saves a backup when the last round was 10 minutes ago (force: now) and something changed.
 *  Returns the new backup's folder, or null. */
export async function backupPass(input: {
  appHome: string; now: number; run: RuntimeRunner; sh: Sh; report?: Json; force?: boolean; notReal?: string | null;
}): Promise<string | null> {
  const dir = join(input.appHome, "data", "backups");
  // Only where the window lives, and only in the account's own environment.
  if (!existsSync(join(input.appHome, "mods")) || input.notReal) return null;
  // The vendored scheduler keeps its own .last.json (its digest is of its own JSON words); while
  // both run, this one keeps its own, so neither reads the other's hash as a change.
  const lastPath = join(dir, ".last.service.json");
  let last: Json = {};
  try { last = JSON.parse(readFileSync(lastPath, "utf8")); } catch { last = {}; }
  if (!input.force && input.now - (last.at || 0) < BACKUP_EVERY_MS) return null;
  const files = await backupNow(input);
  const digest = createHash("sha1").update(JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))))).digest("hex");
  let names = backups(input.appHome);
  let made: string | null = null;
  if (digest !== last.hash || names.length === 0) {
    made = join(dir, new Date(input.now).toISOString().replace(/\.\d+Z$/, "Z").replace(/:/g, "-"));
    const tmp = join(dir, `.new-${process.pid}`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    for (const [name, content] of Object.entries(files)) writeFileSync(join(tmp, name), JSON.stringify(content, null, 1));
    renameSync(tmp, made);
    names = backups(input.appHome);
    for (const old of names.slice(0, -BACKUP_KEEP)) rmSync(join(dir, old), { recursive: true, force: true });
    if (input.report) (input.report.backups ??= []).push(made);
  }
  const saved = made ? made.split("/").at(-1)! : last.saved;
  writeFileSync(`${lastPath}.tmp`, JSON.stringify({ at: input.now, hash: digest, saved }));
  renameSync(`${lastPath}.tmp`, lastPath);
  return made;
}
