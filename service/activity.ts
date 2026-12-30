import type { Database } from "bun:sqlite";
import { readPassState, writePassState } from "../plugins/state/pass-state.ts";

type Json = Record<string, any>;

export type ActivityCounts = { accepted: number; merged: number; duplicate: number; recorded: number; dismissed: number; refused: number };
/** What polling has seen of one source. Nothing here steers a poll: it is what the page shows. */
export type SourceActivity = {
  last_polled_at: string | null;
  last_event_at: string | null;
  last_error: string | null;
  counts: ActivityCounts;
  /** How many polls in a row failed, and when the current run of failures started. */
  consecutive_failures: number;
  first_failure_at: string | null;
  /** Warnings from the most recent poll (e.g. a truncated replay window). */
  last_warnings: string[];
};
/** A source's row as the views return it: what polling saw plus the backfill state of its `since`. */
export type SourceView = SourceActivity & {
  /** Set for a source with a configured `since`: applied or still pending. */
  since_applied?: string | null;
  backfill_pending?: boolean;
  /** Set when the source's one-time backfill was truncated. */
  since_warnings?: string[];
};
/** What one native client has sent. */
export type ClientActivity = { last_event_at: string | null; last_error: string | null; counts: ActivityCounts };
export type IngressActivity = { sources: Record<string, SourceActivity>; clients: Record<string, ClientActivity> };

const emptyCounts = (): ActivityCounts => ({ accepted: 0, merged: 0, duplicate: 0, recorded: 0, dismissed: 0, refused: 0 });
export const emptySourceActivity = (): SourceActivity => ({
  last_polled_at: null, last_event_at: null, last_error: null, counts: emptyCounts(),
  consecutive_failures: 0, first_failure_at: null, last_warnings: [],
});
export const emptyClientActivity = (): ClientActivity => ({ last_event_at: null, last_error: null, counts: emptyCounts() });

/** One poll's outcome for the health line: a failure adds to the run, a good poll clears it. */
export function markPollHealth(record: Pick<SourceActivity, "consecutive_failures" | "first_failure_at">, ok: boolean, at: string): void {
  if (ok) {
    record.consecutive_failures = 0;
    record.first_failure_at = null;
    return;
  }
  record.consecutive_failures = (record.consecutive_failures ?? 0) + 1;
  record.first_failure_at = record.first_failure_at ?? at;
}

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
