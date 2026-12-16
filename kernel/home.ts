// Home: what changed on a home machine since it was last told, in tagged lines. Pure: the
// machine's report and its state are passed in.

import { ALERT } from "./machine.ts";

export type Json = Record<string, any>;

export const LOAD_FOR_MS = 120_000; // the load stays over its limit this long first: one test run's spike is no news
export const BACK_UNDER = 0.9; // back under: below this share of its limit, so a value hovering at it is told once
export const STUCK_AFTER_S = 30 * 60; // busy since at least this long ...
export const STUCK_SHARE = 0.9; // ... at this share of one core all along: stuck
export const LEFTOVER_MS = 24 * 3_600_000; // a finished task's worktree this long after it finished: left over
export const KEEP_MS = 6 * 3_600_000; // lines nobody could be told (no live home Assistant) this long: dropped
export const EVERY_MS = 60_000; // a round reads every home machine this often
export const NEWSLOG_KEEP = 300;

/** Python's round(): half to even. */
export function pyRound(value: number, digits = 0): number {
  const factor = 10 ** digits;
  const scaled = value * factor;
  const floor = Math.floor(scaled);
  const frac = scaled - floor;
  const rounded = Math.abs(frac - 0.5) < 1e-9 ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(scaled);
  return rounded / factor;
}

/** A float as Python prints it: 14.0, 1.37. */
export const pyFloat = (value: number): string => (Number.isInteger(value) ? `${value}.0` : String(value));

/** Each meter told once when over its alert limit long enough, and again (back) once well under.
 *  was/next: {kind: {since, told}}. Returns [next, [(kind, "over" | "back")]]. */
export function judge(was: Json, h: Json, now: number): [Json, [string, string][]] {
  const alert: Record<string, [number, number]> = {
    cpu: [h.load, ALERT.load * h.cores], memory: [h.memory, ALERT.memory], disk: [h.disk, ALERT.disk],
  };
  const hold: Record<string, number> = { cpu: LOAD_FOR_MS, memory: 0, disk: 0 };
  const next: Json = {};
  const events: [string, string][] = [];
  for (const [kind, [value, limit]] of Object.entries(alert)) {
    const w: Json = { ...(was[kind] ?? {}) };
    if (w.told) {
      if (value < limit * BACK_UNDER) events.push([kind, "back"]);
      else next[kind] = w;
      continue;
    }
    if (value <= limit) continue;
    w.since ??= now;
    if (now - w.since >= hold[kind]) {
      w.told = true;
      events.push([kind, "over"]);
    }
    next[kind] = w;
  }
  return [next, events];
}

/** The machine's meters in words. */
export function metersWords(h: Json): string {
  const disks = (h.disks ?? []).map((d: Json) => `${d.path} ${d.pct}% (${d.free_gb} GB free)`).join(" · ");
  return `CPU ${h.cpu}% (load ${pyFloat(h.load)} on ${h.cores} cores) · Memory ${h.memory}% · Disk ${h.disk}%` + (disks ? ` [${disks}]` : "");
}

const attr = (value: unknown): string =>
  String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** One tagged line; the chat strips Herdr's tags. */
export function tagged(tag: string, text: string, attrs: Record<string, unknown> = {}): string {
  const a = Object.entries(attrs).filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => ` ${key}="${attr(value)}"`).join("");
  return `<${tag}${a}>${String(text).replaceAll("<", "‹").replaceAll(">", "›")}</${tag}>`;
}

/** What changed on one home machine since it was last told: [(line, overview words)]. st is its
 *  state ({meters, stuck, worktrees}), updated in place. */
export function healthLines(name: string | null, rep: Json, st: Json, now: number): [string, string][] {
  const out: [string, string][] = [];
  const h = rep.health as Json | undefined;
  const label = name || "this computer";
  if (h) {
    const [meters, events] = judge(st.meters ?? {}, h, now);
    st.meters = meters;
    const names: Record<string, string> = { cpu: "CPU", memory: "Memory", disk: "Disk" };
    const t = rep.top ?? {};
    const uses = [t.memory?.length ? `most memory: ${t.memory.join(", ")}` : "", t.cpu?.length ? `most CPU: ${t.cpu.join(", ")}` : ""]
      .filter(Boolean).join("; ");
    for (const [kind, what] of events) {
      const words = `${names[kind]} ${what === "over" ? "crossed its alert limit" : "is back under its alert limit"}`;
      let text = `${words}. Now: ${metersWords(h)}.` + (uses && what === "over" ? ` ${uses[0].toUpperCase()}${uses.slice(1)}.` : "");
      if (what === "over") text += " Inspect the machine before changing tasks.";
      out.push([tagged("herdr-health", text, { machine: name || "", event: `${kind}-${what}` }), `${words} (${names[kind]} ${h[kind]}%)`]);
    }
  }
  const told = new Set((st.stuck ?? []).map(String));
  const nowStuck: Json[] = rep.stuck ?? [];
  const ids = nowStuck.map((p) => `${p.pid}@${Math.floor(p.start / 60)}`); // pid and start: a reused pid is a new process
  const fresh = nowStuck.filter((_, index) => !told.has(ids[index]));
  st.stuck = ids;
  if (fresh.length > 0) {
    const what = fresh.slice(0, 5).map((p) => `${p.name} (pid ${p.pid}) busy at ${pyRound(p.share * 100)}% of a core for ${pyFloat(p.hours)} h: ${p.args}`).join("; ");
    const more = fresh.length > 5 ? `; and ${fresh.length - 5} more` : "";
    const text = `${fresh.length === 1 ? "A process looks" : `${fresh.length} processes look`} stuck: ${what}${more}. Look before stopping anything; ask the person unless it's clearly yours.`;
    out.push([tagged("herdr-health", text, { machine: name || "", event: "stuck" }), `${fresh.length} process${fresh.length > 1 ? "es look" : " looks"} stuck`]);
  }
  const worktrees: Json[] = rep.worktrees ?? [];
  const toldTrees = new Set((st.worktrees ?? []) as string[]);
  const newTrees = worktrees.filter((w) => !toldTrees.has(w.path));
  if ("worktrees" in rep) st.worktrees = worktrees.map((w) => w.path);
  if (newTrees.length > 0) {
    const one = (w: Json): string => `${w.path} (${w.task ? `${w.task} done ${w.days} d ago` : "no task knows it"}${w.dirty ? ", has uncommitted changes" : ""})`;
    const listed = newTrees.slice(0, 6).map(one).join("; ") + (newTrees.length > 6 ? `; and ${newTrees.length - 6} more` : "");
    const text = `${newTrees.length} leftover worktree${newTrees.length > 1 ? "s" : ""} of finished tasks: ${listed}. Tell the person and `
      + "offer to clean up only what is safely finished (`git worktree remove` in its repo); never remove one with uncommitted changes.";
    out.push([tagged("herdr-health", text, { machine: name || "", event: "worktrees" }), `${newTrees.length} leftover worktree${newTrees.length > 1 ? "s" : ""}`]);
  }
  return out;
}

/** A process row as events read it: busy on a whole core all along for STUCK_AFTER_S or more. */
export function stuckRows(rows: Json[], now: number, self: number): Json[] {
  return rows.filter((p) => p.up >= STUCK_AFTER_S && p.cpu_s >= STUCK_SHARE * p.up && p.pid !== self)
    .map((p) => ({
      pid: p.pid, name: p.name, args: p.args, hours: pyRound(p.up / 3600, 1),
      share: pyRound(p.cpu_s / p.up, 2), start: Math.floor(now / 1000) - p.up,
    }));
}

/** What uses the machine most: the most memory, the most CPU (lifetime share). */
export function topRows(rows: Json[], n = 3): { memory: string[]; cpu: string[] } {
  const gb = (bytes: number): string => `${pyFloat(pyRound(bytes / 2 ** 30, 1))} GB`;
  const mem = [...rows].sort((a, b) => b.rss - a.rss).slice(0, n);
  const cpu = rows.filter((p) => p.up >= 300).sort((a, b) => b.cpu - a.cpu).slice(0, n);
  return {
    memory: mem.map((p) => `${p.name} ${gb(p.rss)} (pid ${p.pid})`),
    cpu: cpu.filter((p) => p.cpu >= 5).map((p) => `${p.name} ${pyRound(p.cpu)}% (pid ${p.pid})`),
  };
}
