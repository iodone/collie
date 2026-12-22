// One holder at a time, in the database: a second caller is told to skip instead of waiting.

import type { Database } from "bun:sqlite";

/** Claims `key` for `leaseMs`; null while another holder's claim is still live. A holder that
 *  never releases — its process died — is outlived by its lease. */
export function tryClaim(db: Database, key: string, now = Date.now(), leaseMs = 15 * 60_000): (() => void) | null {
  // A background pass may outlive the database it was started against: it skips, it never throws.
  let taken = 0;
  try {
    taken = db.run(
      "INSERT INTO claims (key, at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at WHERE claims.at < ?",
      key, now, now - leaseMs,
    ).changes;
  } catch { return null; }
  if (!taken) return null;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { db.run("DELETE FROM claims WHERE key = ?", key); } catch {}
  };
}
