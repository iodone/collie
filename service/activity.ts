import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Json = Record<string, any>;

export type ActivityCounts = { accepted: number; merged: number; duplicate: number; recorded: number; dismissed: number; refused: number };
/** What polling has seen of one source. Nothing here steers a poll: it is what the page shows. */
export type SourceActivity = { last_polled_at: string | null; last_event_at: string | null; last_error: string | null; counts: ActivityCounts };
/** What one native client has sent. */
export type ClientActivity = { last_event_at: string | null; last_error: string | null; counts: ActivityCounts };
export type IngressActivity = { sources: Record<string, SourceActivity>; clients: Record<string, ClientActivity> };

const emptyCounts = (): ActivityCounts => ({ accepted: 0, merged: 0, duplicate: 0, recorded: 0, dismissed: 0, refused: 0 });
export const emptySourceActivity = (): SourceActivity => ({ last_polled_at: null, last_event_at: null, last_error: null, counts: emptyCounts() });
export const emptyClientActivity = (): ClientActivity => ({ last_event_at: null, last_error: null, counts: emptyCounts() });

export const activityPath = (stateDir: string): string => join(stateDir, "ingress-activity.json");

export function readActivity(stateDir: string): IngressActivity {
  const out: IngressActivity = { sources: {}, clients: {} };
  const path = activityPath(stateDir);
  if (!existsSync(path)) return out;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    for (const [name, value] of Object.entries((raw?.sources ?? {}) as Json)) {
      out.sources[name] = { ...emptySourceActivity(), ...(value as Json), counts: { ...emptyCounts(), ...((value as Json)?.counts ?? {}) } };
    }
    for (const [name, value] of Object.entries((raw?.clients ?? {}) as Json)) {
      out.clients[name] = { ...emptyClientActivity(), ...(value as Json), counts: { ...emptyCounts(), ...((value as Json)?.counts ?? {}) } };
    }
  } catch {
    // A state file that cannot be read starts empty; the page then shows "never".
  }
  return out;
}

export function writeActivity(stateDir: string, activity: IngressActivity): void {
  const path = activityPath(stateDir);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: 1, ...activity }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

/** One more of something a source or a client did; an unknown status is not counted. */
export function countActivity(record: { counts: ActivityCounts }, status: string): void {
  if (status in record.counts) record.counts[status as keyof ActivityCounts] += 1;
}
