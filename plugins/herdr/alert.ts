// An agent tells the person something that can't wait: a toast and a sound in every Herdr window.
// Never asks permission. It sets the core label herdr.alert on the caller's own terminal, which
// every Herdr client sees at once, here or on another machine; Herdr shows each new one once.

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { LABELS } from "../../kernel/labels.ts";
import { locate, openStore, readList, type Json, type StoreRoot } from "../task/store.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";

const words = (value: unknown): string => String(value ?? "").split(/\s+/).filter(Boolean).join(" ");

/** The alert as it goes on the terminal's label; the caller's own task's ref when it has one. */
export async function sendAlert(input: {
  run: RuntimeRunner; root: StoreRoot; me: string; title: string; body?: string; task?: string; folder?: string; now: number;
  /** Where the command was typed, when it named no folder. */
  cwd?: string;
}): Promise<Json> {
  const title = words(input.title);
  const body = words(input.body);
  if (!title) throw new Error('Say what can\'t wait: collie alert "Deploy is down" --body "Checks fail on main since 12:40"');
  if (title.length > 240 || body.length > 4000) throw new Error("Keep an alert short: a title and a line or two of why.");
  if (!input.me) throw new Error("Run it from an agent's own terminal (there's no HC_TERMINAL_ID here).");
  const terminal = JSON.parse(await input.run("hc", ["get", input.me, "--json"]).catch(() => "null") || "null");
  const labels = terminal?.labels ?? {};
  let ref: string | null = null;
  if (input.task) {
    const store = openStore(input.root, locate(input.root, input.folder ?? input.cwd ?? process.cwd()), false);
    try {
      ref = store.ref(store.find(input.task));
    } finally {
      store.close(false);
    }
  } else if (labels[LABELS.task]) {
    // Its own task: "<slug>#<n>" -> HERD-44, from that list's prefix.
    const own = String(labels[LABELS.task]);
    const at = own.lastIndexOf("#");
    const slug = at >= 0 ? own.slice(0, at) : own;
    const n = at >= 0 ? own.slice(at + 1) : "";
    const prefix = readList(input.root, slug)?.prefix ?? null;
    ref = prefix ? `${prefix}-${n}` : null;
  }
  // The label holds what a toast shows (the window cuts it again to fit).
  const alert: Json = {
    id: randomBytes(4).toString("hex"), at: input.now, title: title.slice(0, 120), body: body.slice(0, 300),
    ...(ref ? { task: ref } : {}), ...(input.task ? { about: true } : {}),
  };
  try {
    await input.run("hc", ["label", input.me, `${LABELS.alert}=${JSON.stringify(alert)}`]);
  } catch (error) {
    throw new Error(String(error instanceof Error ? error.message : error).trim() || "hc label failed");
  }
  // The words a person reads: who was alerted, about what, and which Task it is about.
  return { ...alert, text: `Alerted ${input.me}: ${alert.title}${ref ? ` (${ref})` : ""}` };
}
