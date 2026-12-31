// What the agent runs on (agent, model, effort, speed, context), for the line under the
// message box, and restarting it with other choices. The log says what it really runs on
// (log.js `meta`); its arguments and settings fill in what the log doesn't say.
// Restarting reuses Herdr's own ways: `collie task switch` for a task's agent, else the
// assistant through `collie assistant restart`. The same agent resumes its conversation; another gets a handoff.
// Either way the new agent starts parked behind this chat (core label herdr.chat).
// Shared: the source is lib/agent.js; bin/sync-shared copies it into each mod in lib/COPIES.
// Edit lib/agent.js, never a mod's copy, then run bin/sync-shared.

import { exec, hc, appHome } from "herdr";
import { LABELS } from "../core/labels.js";
// The rules (names, menus, argv) are core/agents.js, shared with the web app.
import { DEFAULTS, parseDefaults } from "../core/agents.js";
import { MODEL_DISCOVERY } from "./model-discovery.js";
export { MODEL_DISCOVERY };
export * from "../core/agents.js";


export async function defaults(kind, machine) {
  const [config, discovered] = await Promise.all([
    exec("sh", ["-c", DEFAULTS, "defaults", kind], { on: machine }).catch(() => null),
    exec("bun", ["-e", MODEL_DISCOVERY, kind], { on: machine }).catch(() => null),
  ]);
  const base = parseDefaults(kind, config?.stdout ?? "");
  try {
    const models = JSON.parse(discovered?.stdout ?? "null");
    if (Array.isArray(models) && models.length) return { ...base, models };
  } catch {}
  return base;
}

// Restarts the agent `t` (hc get's record) with `argv`, parked behind chat pane `pane`.
// Resolves with the new agent's address.
export async function restart(t, built, pane) {
  const task = t.labels?.[LABELS.task];
  if (task) {
    // collie resumes its own session when the agent stays the same.
    const r = await exec(`${appHome()}/bin/collie`, ["service", "switch", task, "--folder", t.foreground?.cwd ?? t.cwd, "--argv", JSON.stringify(built.base), "--json"]);
    let out = {};
    try { out = JSON.parse(r.stdout || "{}"); } catch {}
    if (r.code !== 0 || !out.terminal) throw new Error((r.stderr || r.stdout).trim() || "collie task switch failed");
    const origin = t.labels?.[LABELS.chatOrigin] || t.address;
    await hc(["label", out.terminal, `herdr.chat=${pane}`, `herdr.chat.origin=${origin}`]);
    // It started in the tab: park it behind this chat, as the Chat switch does.
    await exec("herdr-app", ["do", "terminal.park", "--terminal", out.terminal]);
    return out.terminal;
  }
  // No assistant command on the surface: the door every mod reads through restarts one.
  const r = await exec(`${appHome()}/bin/collie`, ["api", "POST", "/assistant/restart", "--body", JSON.stringify({
    terminal: t.address, argv: built.argv, ...(pane ? { chat: pane } : {}), ...(built.resume ? { resume: true } : {}),
  })]);
  let out = {};
  try { out = JSON.parse(r.stdout || "{}"); } catch {}
  if (r.code !== 0 || !out.terminal) throw new Error((r.stderr || r.stdout).trim() || "The agent didn't restart.");
  return out.terminal;
}
