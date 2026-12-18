// Whether this machine has room for new tasks, in plain words. Pure: the sample and the limits
// are passed in; the adapter reads the machine.

export type Json = Record<string, any>;

export type Sample = {
  at: number; cores: number; load: number; cpu: number;
  mem_total: number; mem_used: number; memory: number;
  disk: number; disks: { path: string; pct: number; free_gb: number }[];
};

/** New tasks wait while the 1-minute load is over this many times the cores, or memory or the
 *  fullest disk (home, /tmp) is over this share (%). A limit set to null is off. */
export const HOLD: Record<string, number | null> = { start_load: 1.0, start_memory: 80, start_disk: 90 };

/** What the home Coordinator is told about: the 1-minute load over this many times the cores, or
 *  memory or the fullest disk over this share (%). */
export const ALERT = { load: 1.5, memory: 90, disk: 90 };

/** The start limits: `given` (Settings for this machine) over the defaults. */
export function holdLimits(given?: Json | null): Record<string, number | null> {
  const out: Record<string, number | null> = { ...HOLD };
  for (const [key, value] of Object.entries(given ?? {})) if (key in out) out[key] = value as number | null;
  return out;
}

/** Why new tasks wait here ("memory is 92% full"), or null when there is room. */
export function holdReason(sample: Sample, limits?: Json | null): string | null {
  const lim = holdLimits(limits);
  if (lim.start_memory !== null && sample.memory > lim.start_memory) return `memory is ${Math.round(sample.memory)}% full`;
  if (lim.start_load !== null && sample.load > lim.start_load * sample.cores) return `CPU is ${Math.round(sample.cpu)}% busy`;
  if (lim.start_disk !== null && sample.disk > lim.start_disk) return `disk is ${Math.round(sample.disk)}% full`;
  return null;
}

/** A machine's start limits: Everywhere's, then this machine's own; a machine's name is its key,
 *  and a settings file Herdr pushed here names it in `here`. */
export function machineLimits(settings: Json, machine?: string | null): Json {
  const key = machine || settings.here || "local";
  return { ...((settings.everywhere ?? {}).machine ?? {}), ...(((settings.machines ?? {})[key] ?? {}).machine ?? {}) };
}

/** This machine's name as Herdr's window knows it, or null. */
export const machineName = (settings: Json): string | null => settings.here || null;
