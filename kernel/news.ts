// What Herdr tells a space's Coordinator about its tasks: one tagged line per change worth telling.
// Pure: the words, the event and the stall are worked out here; sending is the plugins' work.

import { AGENT_NAMES } from "./task-options.ts";
import { starting } from "./task-status.ts";

export type Json = Record<string, any>;

export const NEWS_SETTLE_MS = 5000; // a line waits this long for others of the same moment
export const NEWS_KEEP_MS = 6 * 3_600_000; // undelivered (no Coordinator to tell) this long: dropped
export const QUIET_MS = 20 * 60_000; // Working with nothing happening this long: stalled

/** A span in minutes as people write it: <1m, 5m, 1h. */
export const minutes = (number: number): string => (number < 1 ? "<1m" : number < 60 ? `${number}m` : `${Math.round(number / 60)}h`);

const attr = (value: unknown): string =>
  String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const words = (value: unknown): string => String(value ?? "").split(/\s+/).filter(Boolean).join(" ");

/** What the Coordinator is told when a backup took over: "Codex took over from Claude Code: …". */
export function backupNews(task: Json): string {
  const backup = task.backup ?? {};
  return `${AGENT_NAMES[backup.to] ?? backup.to} took over from ${AGENT_NAMES[backup.from] ?? backup.from}: ${backup.why}`;
}

/** One tagged line. */
export function newsLine(input: { ref: string; task: Json; view: Json; event: string; words?: string | null }): string {
  const { ref, task, view, event } = input;
  const title = words(task.title);
  const note = words(task.agents_md);
  const said = words(task.summary);
  const text = ({
    ready: `${ref} is ready: ${title}` + (said ? ` · ${said}` : "") + (note ? ` · For AGENTS.md: ${note}` : ""),
    "needs-you": `${ref} needs you: ${view.why || "Needs you"} (${title})`,
    failed: `${ref} failed: ${view.why || "Agent stopped"} (${title})`,
    stalled: `${ref} ${input.words} (${title})`,
    "working-again": `${ref} is working again: ${task.back?.why || "its agent is at work again"} (${title})`,
    backup: `${ref} backup: ${input.words} (${title})`,
    done: `${ref} is done (${title})`,
  } as Record<string, string>)[event];
  return `<herdr-news task="${attr(ref)}" event="${event}">${text.replaceAll("<", "‹").replaceAll(">", "›")}</herdr-news>`;
}

/** The event a task's status is worth telling, or null. */
export function newsEvent(view: Json): string | null {
  const event = ({ ready: "ready", done: "done", needs: "needs-you" } as Record<string, string>)[view.status] ?? null;
  if (event === "needs-you" && (view.needs === "stopped" || view.needs === "provider" || String(view.why ?? "").startsWith("Couldn't start"))) {
    return "failed";
  }
  return event;
}

/** (mark, words) when a Working task went quiet (QUIET_MS) or is far past its own time left (its
 *  report's minutes, plus as many again, at least 20, gone by); else null. The mark says which
 *  stall it is: the same one is told once. */
export function stallOf(input: { task: Json; view: Json; last: number; now: number }): [string, string] | null {
  const { task, view, now } = input;
  if (view.status !== "working" || task.state !== "running" || starting(task, now) || task.retry) return null;
  if (now - input.last >= QUIET_MS) {
    return [`quiet:${input.last}`, `went quiet: nothing for ${Math.floor((now - input.last) / 60_000)} min`];
  }
  const progress = task.progress ?? {};
  if (typeof progress.left === "number" && progress.at) {
    const eta = Math.floor(progress.left / 60_000);
    const gone = Math.floor((now - progress.at) / 60_000);
    if (gone > eta + Math.max(eta, 20)) {
      return [`late:${progress.at}`, `is far past its time: said ${minutes(eta)} left, ${minutes(gone)} ago`];
    }
  }
  return null;
}
