// What the agent runs on (agent, model, effort, speed, context), for the line under the
// message box, and restarting it with other choices. The log says what it really runs on
// (log.js `meta`); its arguments and settings fill in what the log doesn't say.
// Restarting reuses Herdr's own ways: `collie-task switch` for a task's agent, else the
// coordinator through `collie coordinator restart`. The same agent resumes its conversation; another gets a handoff.
// Either way the new agent starts parked behind this chat (core label herdr.chat).
// Shared: the source is lib/agent.js; bin/sync-shared copies it into each mod in lib/COPIES.
// Edit lib/agent.js, never a mod's copy, then run bin/sync-shared.

import { exec, hc, appHome } from "herdr";
// The rules (names, menus, argv) are core/agents.js, shared with the web app.
import { DEFAULTS, parseDefaults } from "../core/agents.js";
export * from "../core/agents.js";

export const MODEL_DISCOVERY = String.raw`
import json, subprocess, selectors, sys, time
import { LABELS } from "../core/labels.js";
kind = sys.argv[1]
if kind == "codex":
    command = ["codex", "app-server"]
    messages = [
        {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"collie","version":"0.1.0"}}},
        {"jsonrpc":"2.0","method":"initialized","params":{}},
        {"jsonrpc":"2.0","id":2,"method":"model/list","params":{"includeHidden":False,"limit":100}},
    ]
else:
    command = ["claude", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "-p", ""]
    messages = [{"type":"control_request","request_id":"1","request":{"subtype":"list_models"}}]
process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
models = []
try:
    for message in messages:
        process.stdin.write(json.dumps(message) + "\n")
    process.stdin.flush()
    deadline = time.monotonic() + 20
    selector = selectors.DefaultSelector()
    selector.register(process.stdout, selectors.EVENT_READ)
    while time.monotonic() < deadline:
        if not selector.select(max(0, deadline - time.monotonic())):
            break
        line = process.stdout.readline()
        if not line:
            break
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if kind == "codex" and event.get("id") == 2 and "result" in event:
            models = event["result"].get("data") or []
            break
        if kind == "claude" and event.get("type") == "control_response":
            models = event["response"]["response"].get("models") or []
            break
finally:
    process.kill()
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass
if kind == "codex":
    out = [{"id": m["id"], "label": m.get("displayName") or m["id"],
            "efforts": [e["reasoningEffort"] for e in m.get("supportedReasoningEfforts", [])],
            "defaultEffort": m.get("defaultReasoningEffort"),
            "fast": bool(m.get("additionalSpeedTiers") or m.get("serviceTiers"))} for m in models]
else:
    out = [{"id": m["value"], "label": m.get("displayName") or m["value"],
            "efforts": m.get("supportedEffortLevels", []), "defaultEffort": None, "fast": False} for m in models]
print(json.dumps(out, ensure_ascii=False))
`;

export async function defaults(kind, machine) {
  const [config, discovered] = await Promise.all([
    exec("sh", ["-c", DEFAULTS, "defaults", kind], { on: machine }).catch(() => null),
    exec("python3", ["-c", MODEL_DISCOVERY, kind], { on: machine }).catch(() => null),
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
    // collie-task resumes its own session when the agent stays the same.
    const r = await exec(`${appHome()}/bin/collie`, ["service", "switch", task, "--folder", t.foreground?.cwd ?? t.cwd, "--argv", JSON.stringify(built.base), "--json"]);
    let out = {};
    try { out = JSON.parse(r.stdout || "{}"); } catch {}
    if (r.code !== 0 || !out.terminal) throw new Error((r.stderr || r.stdout).trim() || "collie-task switch failed");
    const origin = t.labels?.[LABELS.chatOrigin] || t.address;
    await hc(["label", out.terminal, `herdr.chat=${pane}`, `herdr.chat.origin=${origin}`]);
    // It started in the tab: park it behind this chat, as the Chat switch does.
    await exec("herdr-app", ["do", "terminal.park", "--terminal", out.terminal]);
    return out.terminal;
  }
  const argv = ["coordinator", "restart", t.address, "--argv", JSON.stringify(built.argv)];
  if (pane) argv.push("--chat", pane);
  if (built.resume) argv.push("--resume");
  const r = await exec(`${appHome()}/bin/collie`, argv);
  const addr = r.stdout.trim().split("\n").pop();
  if (r.code !== 0 || !addr) throw new Error(r.stderr.trim() || "The agent didn't restart.");
  return addr;
}
