// A terminal's status, as the host hands it and as a row shows it. Shared core: the source is
// core/terminal-status.js; bin/collie-sync copies it into each mod listed in lib/COPIES.
// The host reports status either as a word or as { app, state }, and `hc ls` carries no status
// object at all, so every reader has to unwrap it the same way — reading it raw is how a working
// agent came to show as idle.
export const STATUS_WORDS = ["working", "blocked", "done", "idle"];

// The state word the terminal reported, or null when it reported none yet.
export const statusState = (k) => (typeof k?.status === "string" ? k.status : k?.status?.state ?? null);

// The word a row shows: an error needs a human, and anything unrecognized reads as idle.
export const statusWord = (k) => {
  const s = statusState(k);
  return s === "error" ? "blocked" : STATUS_WORDS.includes(s) ? s : "idle";
};
