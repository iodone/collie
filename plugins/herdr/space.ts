// Which Space a command that was given none works in.

import { LABELS } from "../../kernel/labels.ts";
import { runtimeJson, type RuntimeRunner } from "../runtime/runner.ts";

/** The caller's own labels (its pane's, or the chat it is behind), or {} when it has none. */
export async function callerLabels(run: RuntimeRunner): Promise<Record<string, string>> {
  const me = process.env.HC_TERMINAL_ID;
  if (!me) return {};
  const terminal = await runtimeJson(run, "hc", ["get", me, "--json"]).catch(() => null);
  return (terminal?.labels ?? {}) as Record<string, string>;
}

/** The caller's own space from its labels (a pane's, a coordinator's behind a chat, a task
 *  agent's), or null. */
export async function callerSpace(run: RuntimeRunner): Promise<string | null> {
  const labels = await callerLabels(run);
  return labels[LABELS.space] ?? labels[LABELS.coordinatorSpace] ?? labels[LABELS.taskSpace] ?? null;
}

/** The space a command with none of its own works in: the caller's, else the app's current one.
 *  With neither there is no answer to give, and the command says so. */
export async function defaultSpace(run: RuntimeRunner): Promise<string> {
  const own = await callerSpace(run);
  if (own) return own;
  // herdr-app may not be there at all; its answer is only a space when it names one.
  const status = await runtimeJson(run, "herdr-app", ["status"]).catch(() => null);
  const space = status?.space;
  if (typeof space === "string" && space && !space.includes("/")) return space;
  throw new Error("Which space? Pass --space <space id>.");
}
