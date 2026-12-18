// The commands that only hand a flow what it needs: what the service answers for `collie autopilot`,
// `collie feedback send` and `collie artifact`. The orchestration
// (what a tick does, what an Accept writes) stays in CollieService; this is the adapter layer
// between its runtime and those flows.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { argValue, hasFlag } from "../kernel/args.ts";
import { syncText } from "../kernel/machines.ts";
import { sync } from "../plugins/machines/sync.ts";
import { machineOf } from "../plugins/herdr/launch.ts";
import { readSettings, settingsPath } from "../plugins/state/files.ts";
import type { Database } from "bun:sqlite";
import { storeRoot, type Json } from "../plugins/task/store.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";
import { artifactRead } from "./flows/artifacts.ts";
import { autoCommand, type FireOutcome, type FireRequest } from "./flows/automations.ts";
import { checkCommand, completeCommand, listCommand, progressCommand, readCommand, switchCommand } from "./flows/autopilot.ts";
import { feedbackCommand } from "./flows/feedback.ts";
import { homeCommand } from "./flows/home.ts";

/** What these commands need from the service: its runner, its clock and its task store. */
export type CommandContext = {
  run: RuntimeRunner;
  now: number;
  taskStore?: { dir?: string };
  db: Database;
  /** What an automation asks for when it fires; the service's judge answers. */
  onFire: (request: FireRequest) => Promise<FireOutcome>;
};

const rootOf = (ctx: CommandContext) => storeRoot(ctx.taskStore?.dir, ctx.db);
const homeDir = (): string => process.env.HOME ?? "";

/** Where a command was typed: its directory, its terminal, its Space. The service is a unit with
 *  none of them, so a command that means "here" needs the caller to say where here is. */
export type Caller = { cwd?: string; me?: string; space?: string };

export async function auto(ctx: CommandContext, args: string[], caller: Caller = {}): Promise<Json> {
  const settings = readSettings(settingsPath());
  const where = homeDir();
  const result = await autoCommand({
    args, ...caller, root: rootOf(ctx), settings, home: where, now: ctx.now, run: ctx.run, onFire: ctx.onFire,
    machine: machineOf(settings, process.env),
    templates: process.env.COLLIE_TASK_TEMPLATES ?? join(where, ".config", "herdr-core", "templates"),
    worktreesRoot: process.env.COLLIE_WORKTREES ?? join(where, ".local", "share", "collie", "worktrees"),
  });
  return result.feed ?? result.rows ?? { ...result.view, text: result.text };
}

export async function autopilot(ctx: CommandContext, args: string[], caller: Caller = {}): Promise<Json> {
  const options = { ...caller, root: rootOf(ctx), cfg: readSettings(settingsPath()), home: homeDir(), now: ctx.now, run: ctx.run };
  const [sub, ...rest] = args;
  const result = sub === "progress" ? await progressCommand({ ...options, args: rest })
    : sub === "complete" ? await completeCommand({ ...options, args: rest })
      : sub === "check" ? checkCommand({ args: rest, now: options.now })
        : sub === "list" ? await listCommand({ ...options, args: rest })
          : sub === "show" || sub === "heartbeat" ? await readCommand({ ...options, args: rest, sub })
            : ["on", "off", "run-now", "set"].includes(sub)
              ? await switchCommand({ ...options, args: rest, sub: sub as "on" | "off" | "run-now" | "set" })
              : (() => { throw new Error(`autopilot supports only list/show/heartbeat/on/off/set/run-now/progress/complete/check, not ${sub}`); })();
  return { ...result.view, text: result.text };
}

export async function home(ctx: CommandContext, args: string[], caller: Caller = {}): Promise<Json> {
  const where = homeDir();
  const result = await homeCommand({
    args, ...caller, root: rootOf(ctx), cfg: readSettings(settingsPath()), home: where,
    appHome: join(where, ".config", "herdr-app"),
    worktrees: process.env.COLLIE_WORKTREES ?? join(where, ".local", "share", "collie", "worktrees"),
    now: ctx.now, run: ctx.run,
  });
  return { ...result.view, text: result.text };
}

export async function feedback(ctx: CommandContext, args: string[], caller: Caller = {}): Promise<Json> {
  const where = homeDir();
  const result = await feedbackCommand({
    args, ...caller, root: rootOf(ctx), cfg: readSettings(settingsPath()), home: where,
    appHome: join(where, ".config", "herdr-app"),
    now: ctx.now, run: ctx.run,
  });
  return { ...result.view, text: result.text };
}

/** `collie machine sync [machine…] [--check] [--force]`: the same Collie on every machine
 *  herdr-core links to. --check reports only, and answers 1 unless every machine is current. */
export async function machines(ctx: CommandContext, args: string[]): Promise<Json> {
  const [sub, ...rest] = args;
  if (sub !== "sync") throw new Error("machines supports only sync");
  const names = rest.filter((arg) => !arg.startsWith("-"));
  const check = hasFlag(rest, "--check");
  const result = await sync({
    root: rootOf(ctx), home: homeDir(), run: ctx.run, now: ctx.now,
    op: check ? "check" : "install", force: hasFlag(rest, "--force"), ...(names.length ? { names } : {}),
  });
  const failed = check && result.machines.some((row) => row.state !== "current");
  return { ...result, text: syncText(result.machines, result.version), ...(failed ? { code: 1 } : {}) };
}

export async function artifact(ctx: CommandContext, args: string[], cwd = process.cwd(), env: Record<string, string> = {}): Promise<Json> {
  const machine = argValue(args, "--on");
  if (machine) {
    const remoteArgs = args.filter((_, index) => index !== args.indexOf("--on") && index !== args.indexOf("--on") + 1);
    const environment = Object.entries(env).map(([key, value]) => `${key}=${value}`);
    const text = await ctx.run("hc", ["exec", "--on", machine, "--", ...(environment.length ? ["env", ...environment] : []), "collie", "artifact", ...remoteArgs]);
    return { text };
  }
  const modDir = [
    resolve(new URL("../mods/collie-artifacts", import.meta.url).pathname),
    join(homedir(), ".config", "herdr-app", "mods", "collie-artifacts"),
  ].find((path) => existsSync(path));
  if (!modDir) throw new Error("The artifact mod is not installed");
  // Every command is the service's own now: nothing here spawns the mod's runtime adapter.
  return artifactRead({
    args, cwd, home: process.env.HOME ?? homedir(), modDir, env: { ...process.env, ...env }, run: ctx.run,
    db: ctx.db, taskRoot: rootOf(ctx),
  });
}
