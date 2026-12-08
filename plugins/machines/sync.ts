// The same Collie on every machine herdr-core links to: what this machine has installed (its own
// install manifest, and what a sync put here), checked and installed there over `hc exec`. IO
// only; the verdict, the version and the words are the kernel's.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verdict, version as digest, type Json } from "../../kernel/machines.ts";
import { writeJsonAtomic } from "../state/files.ts";
import { withLock, type StoreRoot } from "../task/store.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";

/** Where a sync records what it installed, so a machine that is current is skipped. */
export const STAMP = ".herdr/tools.json";
const INSTALLED = ".config/herdr-app/installed.collie.json";
/** What a person edits on a machine: a copy that changed there is kept, unless --force. */
const PROTECT = [".config/herdr-core/templates/", ".config/collie/roles/", ".config/collie/playbooks/", ".config/collie/skills/"];
/** The entries that must run: tried before they are swapped in. */
const TEST = new Set([".local/bin/collie", ".local/bin/collie-sync", ".config/herdr-app/bin/collie", ".config/herdr-app/bin/collie-sync"]);
const TEST_ARGS = ["--help"];
const CHECK_TIMEOUT = 60;
const INSTALL_TIMEOUT = 180;

export type SyncFile = { path: string; sha: string; mode: number; at: number; protect: boolean; test?: string[]; data: Buffer };
export type Manifest = { version: string; files: SyncFile[] };

/** A JSON document, or null when it is not there or is not one. */
export const readJson = (path: string): Json | null => {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch { return null; }
};

const bare = (file: SyncFile): Json => ({
  path: file.path, sha: file.sha, mode: file.mode, at: file.at, protect: file.protect, ...(file.test ? { test: file.test } : {}),
});

/** What this machine would send: the paths its install manifest and its sync stamp name, with the
 *  modes the manifest gives them. */
function plan(home: string): { paths: string[]; modes: Record<string, number>; stamp: Record<string, { sha?: string; at?: number }> } {
  const installed = readJson(join(home, INSTALLED));
  const stamp = (readJson(join(home, STAMP))?.files ?? {}) as Record<string, { sha?: string; at?: number }>;
  const paths = [...new Set([...Object.keys(installed?.files ?? {}), ...Object.keys(stamp)])].sort();
  return { paths, modes: installed?.modes ?? {}, stamp };
}

/** What this machine would install: every file its install manifest and its sync stamp name, as
 *  it is here. A file this machine does not have is not sent. */
export function manifest(input: { home: string }): Manifest {
  const { paths, modes, stamp } = plan(input.home);
  const files: SyncFile[] = [];
  for (const path of paths) {
    const full = join(input.home, path);
    let data: Buffer;
    try { data = readFileSync(full); } catch { continue; }
    const stat = statSync(full);
    const sha = createHash("sha256").update(data).digest("hex");
    const rec = stamp[path] ?? {};
    files.push({
      path, data, sha,
      mode: modes[path] ?? (stat.mode & 0o777),
      // Installed here by a sync (this machine is someone's remote): its source's time is the
      // stamp's, not when it landed here.
      at: rec.sha === sha && rec.at ? rec.at : Math.trunc(stat.mtimeMs),
      protect: PROTECT.some((prefix) => path.startsWith(prefix)),
      ...(TEST.has(path) ? { test: TEST_ARGS } : {}),
    });
  }
  return { version: digest(files), files };
}

/** The version of what this machine has, for a round that only needs to know whether it changed:
 *  the files are read again only when one of them did (its size, its time, or the modes the
 *  manifest gives them). */
let known: { home: string; key: string; version: string } | null = null;

export function versionHere(home: string): string {
  const { paths, modes } = plan(home);
  const parts = [JSON.stringify(modes)];
  for (const path of paths) {
    try {
      const stat = statSync(join(home, path));
      parts.push(`${path}:${stat.size}:${stat.mtimeMs}`);
    } catch { parts.push(`${path}:gone`); }
  }
  const key = parts.join("\n");
  if (known?.home === home && known.key === key) return known.version;
  const version = manifest({ home }).version;
  known = { home, key, version };
  return version;
}

/** Runs the install program on another machine: its payload goes in on stdin. */
export type Remote = (machine: string, payload: Json, timeout: number) => Promise<Json>;

export const defaultRemote: Remote = async (machine, payload, timeout) => {
  const script = readFileSync(fileURLToPath(new URL("./remote-install.ts", import.meta.url)), "utf8");
  const argv = ["exec", "--on", machine, "--stdin", "--timeout", String(timeout), "--", "bun", "-e", script];
  return await new Promise<Json>((resolve, reject) => {
    const child = spawn("hc", argv, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("timed out")); }, (timeout + 30) * 1000);
    child.on("error", (error) => { clearTimeout(timer); reject(new Error(error.message)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) { reject(new Error((err || out).trim().slice(-300) || `hc exec failed (${code})`)); return; }
      try { resolve(JSON.parse(out.trim().split("\n").at(-1) ?? "")); }
      catch { reject(new Error(`unreadable answer: ${out.trim().slice(-200)}`)); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
};

const hcJson = async (run: RuntimeRunner, args: string[]): Promise<Json | null> => {
  try {
    const value = JSON.parse(await run("hc", [...args, "--json"]) || "null");
    return value && typeof value === "object" ? value : null;
  } catch { return null; }
};

/** This machine's herdr-core links: [{name, state, ...}] (not the temporary ones). */
export async function connectedMachines(run: RuntimeRunner): Promise<Json[]> {
  return ((await hcJson(run, ["machine", "ls"]))?.machines ?? []).filter((machine: Json) => !machine.temporary);
}

/** This machine's herdr-core name (what other machines' cores call it by default). */
export async function coreName(run: RuntimeRunner): Promise<string> {
  return (await hcJson(run, ["server", "status"]))?.core?.name || hostname();
}

/** Checks or installs the tools on one machine: {machine, state, details, ...}; state is current,
 *  drift (some file isn't: details say which and why), failed or unreachable. */
export async function syncMachine(input: {
  machine: string; manifest: Manifest; from: string; remote: Remote; op?: "check" | "install"; force?: boolean;
}): Promise<Json> {
  const { manifest: m, machine } = input;
  const me = { from: input.from, version: m.version, stamp: STAMP, force: Boolean(input.force), files: m.files.map(bare) };
  // An answer that names no file is not a machine that is current: it is one that said nothing.
  const answer = (res: Json): Json => {
    if (!res || typeof res.files !== "object" || res.files === null) throw new Error(`unreadable answer: ${JSON.stringify(res ?? null).slice(0, 200)}`);
    return res;
  };
  try {
    let res = answer(await input.remote(machine, { ...me, op: "check" }, CHECK_TIMEOUT));
    let { state, details } = verdict(res);
    if ((input.op ?? "install") === "install" && state !== "current") {
      const need = new Set(Object.entries(res.files ?? {}).filter(([, s]) => s === "missing" || s === "behind").map(([path]) => path));
      const files = m.files.map((file) => (need.has(file.path) ? { ...bare(file), data: file.data.toString("base64") } : bare(file)));
      res = answer(await input.remote(machine, { ...me, op: "install", files }, INSTALL_TIMEOUT));
      ({ state, details } = verdict(res));
    }
    return {
      machine, state, details, version: m.version, installed: res.stamp?.version, os: res.os, bun: res.bun,
      changed: Object.entries(res.files ?? {}).filter(([, s]) => s === "installed").map(([path]) => path).sort(),
    };
  } catch (error) {
    return { machine, state: "unreachable", details: [error instanceof Error ? error.message : String(error)], version: m.version };
  }
}

/** Every connected machine (or those named), all at once: {version, machines: [...]}; what it
 *  found is kept in .machines.json, under that file's lock. */
export async function sync(input: {
  root: StoreRoot; run: RuntimeRunner; now: number; home?: string; remote?: Remote;
  names?: string[]; op?: "check" | "install"; force?: boolean;
}): Promise<{ version: string; machines: Json[] }> {
  const home = input.home ?? homedir();
  const m = manifest({ home });
  const links = new Map((await connectedMachines(input.run)).map((machine: Json) => [machine.name, machine]));
  const unknown = (input.names ?? []).filter((name) => !links.has(name));
  if (unknown.length) throw new Error(`no machine named ${unknown.join(", ")} here (hc machine ls)`);
  const targets = [...new Set(input.names?.length ? input.names : [...links.keys()])];
  // Nothing installed here means nothing to put there: a machine must not be called current
  // because this one had nothing to send.
  if (targets.length && !m.files.length) throw new Error("nothing to sync: this machine has no Collie install manifest");
  const from = await coreName(input.run);
  const remote = input.remote ?? defaultRemote;
  const machines = await Promise.all(targets.map(async (name): Promise<Json> => {
    const link = links.get(name);
    if (link?.state !== "connected") {
      return { machine: name, state: "unreachable", details: [`herdr-core link ${link?.state}`], version: m.version };
    }
    return syncMachine({
      machine: name, manifest: m, from, remote,
      ...(input.op ? { op: input.op } : {}), ...(input.force !== undefined ? { force: input.force } : {}),
    });
  }));
  const path = join(input.root.dir, ".machines.json");
  await withLock(path, () => {
    const state = readJson(path) ?? {};
    const known = state.machines ??= {};
    for (const row of machines) {
      const entry = known[row.machine] ??= {};
      entry.state = row.state;
      entry.checked = input.now;
      entry.details = row.details;
      if (row.state === "current") entry.synced = m.version;
      else if (entry.synced === m.version) delete entry.synced;
    }
    writeJsonAtomic(path, state);
  });
  return { version: m.version, machines };
}
