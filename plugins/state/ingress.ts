// The service's Ingress state in the database: the lanes, and the dedupe table the event facts
// already are. IO only; what a lane means is the kernel's.

import type { Database } from "bun:sqlite";
import type { Ingress } from "../../kernel/ingress.ts";

type Json = Record<string, any>;
type Lane = { event: Json; open: boolean; dispatch: Json | null; decisionIds?: string[]; cooldown_until?: string; owed?: boolean };

/** The snapshot `Ingress.restore` takes, as the database holds it: an event is a fact, and a lane
 *  points at the one it represents. A dispatch names its lane and space; its message is that event. */
export function readIngress(db: Database): Json {
  const events = (db.query("SELECT source, key, body FROM facts WHERE kind = 'input' AND origin = 'event' ORDER BY seq").all() as { source: string | null; key: string | null; body: string }[])
    .map((row) => [`${row.source}:${row.key}`, JSON.parse(row.body)]);
  const input = db.query("SELECT body FROM facts WHERE kind = 'input' AND id = ?");
  const lanes = (db.query("SELECT * FROM lanes").all() as Record<string, any>[]).flatMap((row) => {
    const found = input.get(row.input_id) as { body: string } | null;
    // A lane whose input is gone is not a lane: nothing can judge it.
    if (!found) return [];
    const message = JSON.parse(found.body);
    const data = JSON.parse(row.data) as { dispatch?: Json; decisionIds?: string[] };
    const lane: Lane = {
      event: message,
      open: Boolean(row.open),
      dispatch: data.dispatch ? { ...data.dispatch, message } : null,
      ...(data.decisionIds ? { decisionIds: data.decisionIds } : {}),
      cooldown_until: row.cooldown_until ?? undefined,
      ...(row.owed === null ? {} : { owed: Boolean(row.owed) }),
    };
    return [[row.lane_key, lane]];
  });
  return { version: 1, events, lanes };
}

/** The lanes as they are now, replaced whole. The events are facts; only a lane is kept here. */
export function saveLanes(db: Database, lanes: [string, Lane][]): void {
  db.transaction(() => {
    db.run("DELETE FROM lanes");
    const insert = db.query("INSERT INTO lanes (lane_key, input_id, open, cooldown_until, owed, data) VALUES (?, ?, ?, ?, ?, ?)");
    for (const [key, lane] of lanes) {
      insert.run(
        key, lane.event?.id ?? null, lane.open ? 1 : 0,
        lane.cooldown_until ?? null, lane.owed === undefined ? null : (lane.owed ? 1 : 0),
        JSON.stringify({
          ...(lane.dispatch ? { dispatch: { kind: lane.dispatch.kind, laneKey: lane.dispatch.laneKey, space: lane.dispatch.space } } : {}),
          ...(lane.decisionIds ? { decisionIds: lane.decisionIds } : {}),
        }),
      );
    }
  })();
}

/** The lanes of a running Ingress, saved. */
export function writeLanes(db: Database, ingress: Ingress): void {
  saveLanes(db, (ingress.snapshot() as { lanes: [string, Lane][] }).lanes);
}
