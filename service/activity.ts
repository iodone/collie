import type { Database } from "bun:sqlite";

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

/** What polling has seen, as the database holds it: one row per source and per client. */
export function readActivity(db: Database): IngressActivity {
  const out: IngressActivity = { sources: {}, clients: {} };
  const rows = db.query("SELECT scope, key, value FROM pass_state WHERE pass = 'activity'").all() as { scope: string; key: string; value: string }[];
  for (const row of rows) {
    const value = JSON.parse(row.value) as Json;
    if (row.scope === "sources") out.sources[row.key] = { ...emptySourceActivity(), ...value, counts: { ...emptyCounts(), ...(value.counts ?? {}) } };
    else if (row.scope === "clients") out.clients[row.key] = { ...emptyClientActivity(), ...value, counts: { ...emptyCounts(), ...(value.counts ?? {}) } };
  }
  return out;
}

export function writeActivity(db: Database, activity: IngressActivity): void {
  db.transaction(() => {
    db.run("DELETE FROM pass_state WHERE pass = 'activity'");
    const insert = db.query("INSERT INTO pass_state (pass, scope, key, value, at) VALUES ('activity', ?, ?, ?, ?)");
    const at = new Date().toISOString();
    for (const [name, value] of Object.entries(activity.sources)) insert.run("sources", name, JSON.stringify(value), at);
    for (const [name, value] of Object.entries(activity.clients)) insert.run("clients", name, JSON.stringify(value), at);
  })();
}

/** One more of something a source or a client did; an unknown status is not counted. */
export function countActivity(record: { counts: ActivityCounts }, status: string): void {
  if (status in record.counts) record.counts[status as keyof ActivityCounts] += 1;
}
