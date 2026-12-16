// The chat's question card: what it answers for a permission request (a Codex worker's permission
// is answerable in its chat, on the web too), or "" — no decision, so Codex asks in its terminal.
// Codex runs every hook it has and waits for all, so ask-hook.sh's own copy steps aside for an
// agent with this hook, and this one runs it, marked HERDR_ASK_CHAINED.

import { existsSync } from "node:fs";
import { join } from "node:path";

export const ASK_TIMEOUT_S = 1800;

/** The chat's question-card hook (mods/collie-chat/ask-hook.sh) where Herdr's app home has it. */
export function askHook(appHome: string): string | null {
  const hook = join(appHome, "mods", "collie-chat", "ask-hook.sh");
  return existsSync(hook) ? hook : null;
}

/** The card's answer for a raw hook payload, or "". */
export async function askCard(raw: string, input: { appHome: string; timeoutS?: number }): Promise<string> {
  const hook = askHook(input.appHome);
  if (!hook) return "";
  const child = Bun.spawn(["sh", hook], {
    stdin: "pipe", stdout: "pipe", stderr: "ignore",
    env: { ...process.env, HERDR_ASK_CHAINED: "1" },
  });
  // The hook reads the request from stdin: it must see the end of it.
  child.stdin.write(raw);
  await child.stdin.end();
  const timer = setTimeout(() => child.kill(), (input.timeoutS ?? ASK_TIMEOUT_S - 10) * 1000);
  try {
    const out = (await new Response(child.stdout).text()).trim();
    try {
      JSON.parse(out);
      return out;
    } catch {
      return "";
    }
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}
