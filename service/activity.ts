import type { Database } from "bun:sqlite";
import { readPassState, writePassState } from "../plugins/state/pass-state.ts";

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

/** What polling has seen, as the database holds it: two memos, sources and clients. */
export function readActivity(db: Database): IngressActivity {
  const out: IngressActivity = { sources: {}, clients: {} };
  for (const [scope, into] of [["sources", out.sources], ["clients", out.clients]] as const) {
    for (const [name, value] of Object.entries(readPassState(db, "activity", scope) as Record<string, Json>)) {
      const empty = scope === "sources" ? emptySourceActivity() : emptyClientActivity();
      into[name] = { ...empty, ...value, counts: { ...emptyCounts(), ...(value.counts ?? {}) } };
    }
  }
  return out;
}

export function writeActivity(db: Database, activity: IngressActivity): void {
  writePassState(db, "activity", activity.sources, "sources");
  writePassState(db, "activity", activity.clients, "clients");
}

/** One more of something a source or a client did; an unknown status is not counted. */
export function countActivity(record: { counts: ActivityCounts }, status: string): void {
  if (status in record.counts) record.counts[status as keyof ActivityCounts] += 1;
}
