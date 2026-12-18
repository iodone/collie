// The service's Ingress state in the database: the lanes. IO only; what a lane means is the
// kernel's. Dedupe is not kept here: the input facts already are the dedupe table.

import type { Database } from "bun:sqlite";
import type { Ingress } from "../../kernel/ingress.ts";

type Json = Record<string, any>;
type Lane = { input: Json; open: boolean; dispatch: Json | null; cooldown_until?: string; owed?: boolean };

/** The snapshot `Ingress.restore` takes, as the database holds it: a lane points at the input it
 *  represents. A dispatch names its lane and space; its input is that input. */
export function readIngress(db: Database): Json {
  const inputRow = db.query("SELECT body FROM facts WHERE kind = 'input' AND id = ?");
  const lanes = (db.query("SELECT * FROM lanes").all() as Record<string, any>[]).flatMap((row) => {
    const found = inputRow.get(row.input_id) as { body: string } | null;
    // A lane whose input is gone is not a lane: nothing can judge it.
    if (!found) return [];
    const input = JSON.parse(found.body);
    const data = JSON.parse(row.data) as { dispatch?: Json };
    const lane: Lane = {
      input,
      open: Boolean(row.open),
      dispatch: data.dispatch ? { ...data.dispatch, input } : null,
      cooldown_until: row.cooldown_until ?? undefined,
      ...(row.owed === null ? {} : { owed: Boolean(row.owed) }),
    };
    return [[row.lane_key, lane]];
  });
  return { version: 1, lanes };
}

/** The lanes as they are now, replaced whole. */
export function saveLanes(db: Database, lanes: [string, Lane][]): void {
  db.transaction(() => {
    db.run("DELETE FROM lanes");
    const insert = db.query("INSERT INTO lanes (lane_key, input_id, open, cooldown_until, owed, data) VALUES (?, ?, ?, ?, ?, ?)");
    for (const [key, lane] of lanes) {
      insert.run(
        key, lane.input?.id ?? null, lane.open ? 1 : 0,
        lane.cooldown_until ?? null, lane.owed === undefined ? null : (lane.owed ? 1 : 0),
        JSON.stringify({
          ...(lane.dispatch ? { dispatch: { kind: lane.dispatch.kind, laneKey: lane.dispatch.laneKey, space: lane.dispatch.space } } : {}),
        }),
      );
    }
  })();
}

/** The lanes of a running Ingress, saved. */
export function writeLanes(db: Database, ingress: Ingress): void {
  saveLanes(db, (ingress.snapshot() as { lanes: [string, Lane][] }).lanes);
}
