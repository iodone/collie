// What this machine is doing right now: its load, its memory, its disks — read here, judged by
// kernel/machine.ts.

import { spawnSync } from "node:child_process";
import { readFileSync, statSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { holdReason, machineLimits, machineName, type Json, type Sample } from "../../kernel/machine.ts";

const MAC = process.platform === "darwin";

const run = (argv: string[]): string => {
  try {
    return spawnSync(argv[0], argv.slice(1), { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" }).stdout ?? "";
  } catch {
    return "";
  }
};

/** (total, in use) in bytes: in use is what isn't available. */
function memory(): [number, number] {
  if (!MAC) {
    let text = "";
    try { text = readFileSync("/proc/meminfo", "utf8"); } catch { text = ""; }
    const kb = (name: string): number => {
      const found = new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text);
      return found ? Number(found[1]) * 1024 : 0;
    };
    const total = kb("MemTotal");
    return [total, Math.max(0, total - (kb("MemAvailable") || kb("MemFree")))];
  }
  const total = Number(run(["sysctl", "-n", "hw.memsize"]).trim() || 0);
  const vm = run(["vm_stat"]);
  const page = Number(/page size of (\d+)/.exec(vm)?.[1] ?? 4096);
  const pages = (name: string): number => {
    const found = new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(vm);
    return found ? Number(found[1]) * page : 0;
  };
  const free = pages("Pages free") + pages("Pages inactive") + pages("Pages speculative") + pages("Pages purgeable");
  return [total, total ? Math.max(0, total - free) : 0];
}

/** Home and /tmp, once each when they're one disk: % full as df counts it (used over what an
 *  ordinary user could have). */
function disks(home: string): Sample["disks"] {
  const out: Sample["disks"] = [];
  const seen = new Set<number>();
  for (const path of [home, "/tmp"]) {
    try {
      const stats = statfsSync(path);
      const device = statSync(path).dev;
      if (seen.has(device)) continue;
      seen.add(device);
      const used = (stats.blocks - stats.bfree) * stats.bsize;
      const avail = stats.bavail * stats.bsize;
      if (used + avail <= 0) continue;
      out.push({
        path: path === home ? "home" : path,
        pct: Math.round((used * 100) / (used + avail)),
        free_gb: Math.round(avail / 2 ** 30),
      });
    } catch { /* not here */ }
  }
  return out;
}

/** {cores, load, cpu, memory, disk, ...}: cpu is the 1-minute load over the cores (%), memory in
 *  use (%), disk the fullest (%). */
export function sampleMachine(home: string, now = Date.now()): Sample {
  const cores = (typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 0) || 1;
  const load = (() => {
    try { return require("node:os").loadavg()[0] as number; } catch { return 0; }
  })();
  const [total, used] = memory();
  const list = disks(home);
  return {
    at: now, cores, load: Math.round(load * 100) / 100, cpu: Math.round((load * 100) / cores),
    mem_total: total, mem_used: used, memory: total ? Math.round((used * 100) / total) : 0,
    disk: Math.max(0, ...list.map((disk) => disk.pct)), disks: list,
  };
}

/** Why new tasks wait on this machine now, or null. Anything that cannot be read is no reason. */
export function machineHold(input: { settings: Json; home: string; storeDir: string; now?: number }): string | null {
  try {
    let hold: Json = {};
    try { hold = JSON.parse(readFileSync(join(dirname(input.storeDir.replace(/\/+$/, "")), "machine-hold.json"), "utf8")); } catch { hold = {}; }
    const limits = hold.limits ?? machineLimits(input.settings, hold.machine ?? null);
    const why = holdReason(sampleMachine(input.home, input.now), limits);
    if (!why) return null;
    const name = hold.machine || machineName(input.settings);
    return name ? `${name}'s ${why}` : `This computer's ${why}`;
  } catch {
    return null;
  }
}
