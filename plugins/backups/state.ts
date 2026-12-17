// Backups of every machine's spaces: Herdr keeps each machine's spaces, tabs and splits in that
// machine's herdr-core (docs.json, its "herdr-app" document) with no history, and the sidebar's
// sections and icons are pruned when their spaces go. So every 10 minutes a round saves, where
// the window lives, each connected machine's document and live terminals, and the sidebar's own
// state. A round that finds nothing changed saves nothing. IO only.

import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { dumpState } from "../state/db.ts";
import { readPassState, writePassState } from "../state/pass-state.ts";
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
export async function backupNow(input: { run: RuntimeRunner; sh: Sh; appHome: string; db: Database }): Promise<Record<string, Json>> {
  const machines = JSON.parse(await input.run("hc", ["machine", "ls", "--json"]).catch(() => "{}") || "{}").machines ?? [];
  const names: (string | null)[] = [null, ...machines.filter((machine: Json) => machine.state === "connected" && !machine.temporary).map((machine: Json) => machine.name)];
  // All at once: a slow machine holds up the round by its own timeout only.
  const states = await Promise.all(names.map((name) => machineState(name, input.sh)));
  const out: Record<string, Json> = {};
  names.forEach((name, index) => { out[`${name ?? THIS}.json`] = { machine: name, ...states[index] }; });
  let shared: Json = {};
  try { shared = JSON.parse(readFileSync(join(input.appHome, "shared.json"), "utf8")); } catch { shared = {}; }
  out["sidebar.json"] = Object.fromEntries(SIDEBAR_KEYS.map((key) => [key, shared[key] ?? null]));
  // What Collie itself keeps: the ledger, the task lists, the artifacts, the lanes and every
  // pass's state. Herdr's own documents are above; this is the half a lost disk would take. The
  // round's own record of when it last saved is not content: with it, every round would find a
  // change and save again.
  const tables = dumpState(input.db);
  tables.pass_state = (tables.pass_state ?? []).filter((row) => row.pass !== "backups");
  out["collie-state.json"] = { machine: null, tables };
  return out;
}

/** What a round compares: the tables a lost disk would take. A pass rewrites its own state on every
 *  tick and a row's `at` says when, not what — those are saved, but a round that only they changed
 *  saves nothing. */
const DURABLE = ["artifacts", "facts", "task_lists", "tasks"];
const comparable = (files: Record<string, Json>): Record<string, Json> =>
  Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, content]) => [
    name,
    name === "collie-state.json"
      ? { ...content, tables: Object.fromEntries(DURABLE.map((table) => [table, content.tables?.[table] ?? []])) }
      : content,
  ]));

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
  db: Database;
}): Promise<string | null> {
  const dir = join(input.appHome, "data", "backups");
  // Only where the window lives, and only in the account's own environment.
  if (!existsSync(join(input.appHome, "mods")) || input.notReal) return null;
  const last = readPassState(input.db, "backups");
  if (!input.force && input.now - (last.at || 0) < BACKUP_EVERY_MS) return null;
  const files = await backupNow(input);
  const digest = createHash("sha1").update(JSON.stringify(comparable(files))).digest("hex");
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
  writePassState(input.db, "backups", { at: input.now, hash: digest, saved });
  return made;
}

// ---- what a backup would recreate (a dry run: nothing is changed) --------------------------

/** A tab's panes, in order: its layout tree's blocks. */
export function* blocks(node: Json): Generator<Json> {
  if (node?.type === "block") yield node;
  for (const child of node?.children ?? []) yield* blocks(child);
}

const readJson = (path: string): Json | null => {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
};

/** What a backup holds, as the spaces it would recreate, machine by machine. */
export function restorePlan(folder: string): Json {
  const sidebar = readJson(join(folder, "sidebar.json")) ?? {};
  // Icons as Collie keeps them (collie.spaceIcons). An older backup may still hold the chat key
  // ("spaces-chat": icons, sections, pins): read for its own sake, never written.
  const side = sidebar["spaces-chat"] ?? {};
  const sections: Json[] = side.sections ?? [];
  const icons: Json = sidebar["collie.spaceIcons"] ?? side.icons ?? {};
  const out: Json = { backup: folder.split("/").filter(Boolean).at(-1) ?? folder, machines: [], sections, icons, pinned: side.pinned ?? [] };
  let names: string[] = [];
  try { names = readdirSync(folder).sort((a, b) => (a === `${THIS}.json` ? -1 : b === `${THIS}.json` ? 1 : a < b ? -1 : 1)); } catch { names = []; }
  for (const name of names) {
    // Collie's own state is not a machine's document: it is restored with `collie service restore`.
    if (!name.endsWith(".json") || name === "sidebar.json" || name === "collie-state.json") continue;
    const data = readJson(join(folder, name)) ?? {};
    const machine = data.machine ?? null;
    const prefix = machine ? `${machine}/` : "";
    const live = new Map((data.terminals ?? []).map((t: Json) => [t.address, t]));
    const spaces: Json[] = [];
    for (const space of data.doc?.spaces ?? []) {
      const sid = prefix + space.id;
      const tabs: Json[] = [];
      for (const tab of space.tabs ?? []) {
        const panes: Json[] = [];
        for (const block of blocks(tab.root ?? {})) {
          const content = block.content ?? {};
          const terminal = content.terminal ?? content.props?.terminal ?? null;
          panes.push({ mod: content.mod ?? null, terminal, was: terminal ? live.get(terminal) ?? null : null });
        }
        tabs.push({ id: tab.id, name: tab.name ?? null, panes });
      }
      spaces.push({
        id: space.id, name: space.name ?? null, folder: space.folder ?? null,
        section: sections.find((s) => (s.spaces ?? []).includes(sid))?.name ?? null,
        icon: icons[sid] ?? null, pinned: (side.pinned ?? []).includes(sid), tabs,
      });
    }
    out.machines.push({ machine, error: data.error ?? null, spaces });
  }
  return out;
}

const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "xonsh", "pwsh", "powershell", "elvish"]);
const quote = (part: string): string => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", `'\\''`)}'`);

/** `restore-spaces [backup|latest]`: what one backup would recreate, as words and as the plan. */
export function restoreSpaces(input: { appHome: string; backup?: string | null }): { plan: Json; text: string } {
  const names = backups(input.appHome);
  if (!input.backup) {
    return {
      plan: { backups: names },
      text: names.length > 0 ? `${names.join("\n")}\nrestore-spaces <backup> (or latest) shows what one would recreate.` : `No backups in ${join(input.appHome, "data", "backups")} yet.`,
    };
  }
  const pick = input.backup === "latest" && names.length > 0 ? names[names.length - 1] : input.backup;
  const folder = existsSync(pick) ? pick : join(input.appHome, "data", "backups", pick);
  if (!existsSync(folder)) throw new Error(`No backup ${input.backup}: see collie service rebuild`);
  const plan = restorePlan(folder);
  const rows: string[] = [`Backup ${plan.backup}. Dry run: nothing is changed.`, ""];
  for (const m of plan.machines) {
    const where = m.machine ?? THIS;
    if (m.error) {
      rows.push(`${where}: not saved (${m.error})`, "");
      continue;
    }
    rows.push(`${where}: ${m.spaces.length} space(s)`);
    const on = m.machine ? ["--on", m.machine] : [];
    for (const space of m.spaces) {
      const look = [space.icon && `icon ${space.icon}`, space.section && `section "${space.section}"`, space.pinned && "pinned"].filter(Boolean).join(", ");
      rows.push(`  space "${space.name}" in ${space.folder}  [${space.id}]` + (look ? `  (${look})` : ""));
      for (const tab of space.tabs) {
        rows.push(`    tab "${tab.name}"  [${tab.id}]`);
        for (const pane of tab.panes) {
          const was = pane.was ?? {};
          const what = was.agent || (pane.mod ? `mod ${pane.mod}` : null) || "terminal";
          // A pane with no record of what it was (an empty one) wasn't live when the backup was saved.
          const known = Object.keys(was).length > 0;
          rows.push(`      ${pane.terminal || "-"}: ${what}` + (was.cwd ? ` in ${was.cwd}` : "") + (known || !pane.terminal ? "" : " (not live when saved)"));
          if (pane.terminal && (was.cwd || space.folder)) {
            const prog = !was.agent || SHELLS.has(was.agent) ? "<its shell>" : `<${was.agent}, resumed by hand>`;
            rows.push("        would run: " + ["hc", "run", ...on, "--keep", "--cwd", was.cwd ?? space.folder,
              "--label", `herdr.space=${space.id}`, "--label", `herdr.tab=${tab.id}`, "--"].map(quote).join(" ") + ` ${prog}`);
          }
        }
      }
    }
    rows.push("");
  }
  return { plan, text: rows.join("\n").replace(/\s+$/, "") };
}
