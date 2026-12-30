// What an agent runs on (agent, model, effort, speed, context) and how to start it again with other choices: the
// rules both the window's model menu (lib/agent.js, mods/collie-chat-models) and the web app's use. Reading an agent's own
// settings and restarting it run where each side runs commands (lib/agent.js, service/agents.ts).
// Shared agent definitions: this file is the source (lib/COPIES); bun bin/collie-sync copies it
// into the mods that bundle it. Edit here, never a mod copy.
export const NAMES = { claude: "Claude Code", codex: "Codex", omp: "oh-my-pi", pi: "Pi" };

// The efforts a model typed by id gets, when the CLI says nothing about it.
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORTS = ["low", "medium", "high", "xhigh"];
const OMP_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent", "auto"];
const PI_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const EFFORTS = { claude: CLAUDE_EFFORTS, codex: CODEX_EFFORTS, omp: OMP_EFFORTS, pi: PI_EFFORTS };
export const effortsFor = (agent) => EFFORTS[agent] ?? CODEX_EFFORTS;
// The older shared effort words stay accepted for Claude Code and Codex so saved settings
// and tasks keep loading; omp and pi use the levels their own CLIs accept.
const LEGACY_EFFORTS = ["high", "low", "lowest", "max", "medium", "minimal", "none", "ultra", "xhigh"];
// A task with no agent runs on Claude Code, so an unknown agent is checked against the same
// legacy words instead of accepting the union of every CLI's levels.
export const effortChoices = (agent) => agent === "omp" || agent === "pi" ? EFFORTS[agent] : LEGACY_EFFORTS;
// Permission modes as each CLI has them (Claude: --permission-mode, or
// --dangerously-skip-permissions for full access; Codex: its sandbox and approvals;
// omp: --approval-mode=write or --auto-approve; pi has no permission mode).
const PERMS = {
  claude: [{ id: "manual", label: "Ask" }, { id: "auto", label: "Auto" }, { id: "acceptEdits", label: "Accept edits" },
    { id: "plan", label: "Plan" }, { id: "bypassPermissions", label: "Full access" }],
  codex: [{ id: "read-only", label: "Read only" }, { id: "auto", label: "Auto" }, { id: "full", label: "Full access" }],
  omp: [{ id: "manual", label: "Ask" }, { id: "auto", label: "Auto" }, { id: "full", label: "Full access" }],
  pi: [],
};

// What a model id says, in words: "claude-opus-5-5" → "Opus 5.5", "opus[1m]" → "Opus 1M".
export function modelName(id) {
  if (!id) return null;
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?/.exec(id);
  if (m) return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? "." + m[3] : ""}`;
  const a = /^([a-z]+)(\[1m\])?$/.exec(id);
  if (a) return `${a[1][0].toUpperCase()}${a[1].slice(1)}${a[2] ? " 1M" : ""}`;
  return id;
}

// A flag's value in argv: --model x, --model=x, or -m x.
function flag(argv, ...names) {
  for (let i = argv.length - 1; i >= 0; i--) {
    for (const n of names) {
      if (argv[i] === n && i + 1 < argv.length) return argv[i + 1];
      if (argv[i].startsWith(n + "=")) return argv[i].slice(n.length + 1);
    }
  }
  return null;
}
// Codex's -c key=value overrides.
function overrides(argv) {
  const out = {};
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] !== "-c" && argv[i] !== "--config") continue;
    const m = /^([\w.]+)=(.*)$/.exec(argv[i + 1]);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

// The agent's own settings on its machine: Claude's settings.json, Codex's config.toml and
// model list, omp's config.yml and pi's settings.json. Read once per agent process.
export const DEFAULTS = `
if [ "$1" = claude ]; then
  f="$HOME/.claude/settings.json"
  command -v jq >/dev/null && [ -f "$f" ] && jq -r '"model\\t\\(.model // "")", "effort\\t\\(.effortLevel // "")", "fast\\t\\(if .fastMode == true then "on" else "" end)", "per\\t\\(.modelSettings // {} | with_entries(.value |= (.effortLevel // null)) | tojson)", "mode\\t\\(.permissions.defaultMode // "")"' "$f" 2>/dev/null
elif [ "$1" = codex ]; then
  f="$HOME/.codex/config.toml"
  for k in model model_reasoning_effort service_tier sandbox_mode approval_policy; do
    printf '%s\\t%s\\n' "$k" "$(sed -n "s/^$k[[:space:]]*=[[:space:]]*\\"\\{0,1\\}\\([^\\"]*\\)\\"\\{0,1\\}.*/\\1/p" "$f" 2>/dev/null | head -1)"
  done
  c="$HOME/.codex/models_cache.json"
  [ -f "$c" ] && { printf 'models\\t'; tr -d '\\n' < "$c"; echo; }
elif [ "$1" = omp ]; then
  f="$HOME/.omp/agent/config.yml"
  if [ -f "$f" ]; then
    m=$(awk '/^modelRoles:/{r=1;next} /^[^ ]/{r=0} r && /^[[:space:]]+default:/{sub(/^[[:space:]]+default:[[:space:]]*/,""); print; exit}' "$f")
    t=$(awk '/^[^ ]/{r=0} /^(thinking|defaultThinkingLevel|thinkingLevel):/{sub(/^[^:]*:[[:space:]]*/,""); print; exit}' "$f")
    mode=$(awk '/^tools:/{r=1;next} /^[^ ]/{r=0} r && /^[[:space:]]+approvalMode:/{sub(/^[[:space:]]+approvalMode:[[:space:]]*/,""); print; exit}' "$f")
    [ -n "$m" ] && printf 'model\\t%s\\n' "$m"
    [ -n "$t" ] && printf 'effort\\t%s\\n' "$t"
    [ -n "$mode" ] && printf 'mode\\t%s\\n' "$mode"
  fi
elif [ "$1" = pi ]; then
  f="$HOME/.pi/agent/settings.json"
  command -v jq >/dev/null && [ -f "$f" ] && jq -r '"model\\t\\(if .defaultProvider and .defaultModel then "\\(.defaultProvider)/\\(.defaultModel)" else (.defaultModel // "") end)", "effort\\t\\(.thinking // .defaultThinkingLevel // "")"' "$f" 2>/dev/null
fi
true`;

function parsePer(text) {
  try { return JSON.parse(text || "{}") ?? {}; } catch { return {}; }
}

// The agent's own settings, from DEFAULTS' output on its machine.
export function parseDefaults(kind, stdout) {
  const out = {};
  for (const line of (stdout ?? "").split("\n")) {
    const t = line.indexOf("\t");
    if (t > 0) out[line.slice(0, t)] = line.slice(t + 1);
  }
  let models = null;
  if (out.models) {
    try {
      models = (JSON.parse(out.models).models ?? []).filter((m) => m.visibility !== "hide").map((m) => ({
        id: m.slug, label: m.display_name || m.slug,
        efforts: (m.supported_reasoning_levels ?? []).map((l) => l.effort).filter(Boolean),
        fast: (m.service_tiers ?? []).length > 0,
        defaultEffort: m.default_reasoning_level ?? null,
      }));
    } catch {}
  }
  if (kind === "claude") {
    return { model: out.model || null, effort: out.effort || null, fast: Boolean(out.fast), per: parsePer(out.per), mode: out.mode || null, models };
  }
  if (kind === "codex") {
    return { model: out.model || null, effort: out.model_reasoning_effort || null, fast: ["fast", "priority"].includes(out.service_tier),
      sandbox: out.sandbox_mode || null, approval: out.approval_policy || null, models };
  }
  if (kind === "omp") {
    const mode = out.mode || null;
    const perm = mode === "yolo" ? "full" : mode === "write" ? "auto" : mode ? "manual" : null;
    return { model: out.model || null, effort: out.effort || null, fast: null, mode, perm, models };
  }
  return { model: out.model || null, effort: out.effort || null, fast: false, perm: null, mode: null, models };
}

// What the agent runs on now: { agent, model, effort, fast, used, window, alias }.
export function current(kind, argv, meta, dflt) {
  argv = argv ?? [];
  meta = meta ?? {};
  dflt = dflt ?? {};
  if (kind === "claude") {
    const alias = flag(argv, "--model") ?? dflt.model;
    let fast = dflt.fast;
    const s = flag(argv, "--settings");
    if (s && /"fastMode"\s*:\s*(true|false)/.test(s)) fast = /"fastMode"\s*:\s*true/.test(s);
    if (meta.speed) fast = meta.speed === "fast";
    const big = /\[1m\]/.test(alias ?? "") || (meta.used ?? 0) > 200000;
    // Claude keeps an effort per model (modelSettings), known once the log names the model.
    const per = meta.model ? dflt.per?.[meta.model] ?? dflt.per?.[meta.model.replace(/-\d+$/, "")] : null;
    const perm = argv.includes("--dangerously-skip-permissions") ? "bypassPermissions" : flag(argv, "--permission-mode") ?? dflt.mode ?? "manual";
    return { agent: "claude", model: meta.model ?? alias, alias, effort: meta.effort ?? flag(argv, "--effort") ?? per ?? dflt.effort,
      fast: Boolean(fast), perm: perm === "default" ? "manual" : perm, used: meta.used ?? null, window: meta.window ?? (big ? 1000000 : 200000) };
  }
  if (kind === "omp") {
    const model = meta.model ?? flag(argv, "--model") ?? dflt.model;
    const tier = flag(argv, "--service-tier");
    const fast = tier ? ["priority", "fast"].includes(tier) : Boolean(dflt.fast);
    const mode = flag(argv, "--approval-mode");
    const perm = argv.includes("--auto-approve") || mode === "yolo" ? "full"
      : mode === "write" ? "auto"
      : mode ? "manual"
      : dflt.perm ?? "manual";
    return { agent: "omp", model, label: dflt.models?.find((m) => m.id === model)?.label ?? null,
      effort: meta.effort ?? flag(argv, "--thinking") ?? dflt.effort, fast, perm, used: meta.used ?? null, window: meta.window ?? null };
  }
  if (kind === "pi") {
    const model = meta.model ?? flag(argv, "--model") ?? dflt.model;
    return { agent: "pi", model, label: dflt.models?.find((m) => m.id === model)?.label ?? null,
      effort: meta.effort ?? flag(argv, "--thinking") ?? dflt.effort, fast: false, perm: null,
      used: meta.used ?? null, window: meta.window ?? null };
  }
  const o = overrides(argv);
  const tier = o.service_tier;
  const model = meta.model ?? flag(argv, "-m", "--model") ?? o.model ?? dflt.model;
  const sandbox = flag(argv, "-s", "--sandbox") ?? o.sandbox_mode ?? dflt.sandbox;
  const perm = argv.includes("--dangerously-bypass-approvals-and-sandbox") || sandbox === "danger-full-access" ? "full"
    : sandbox === "read-only" ? "read-only" : "auto";
  return { agent: "codex", model, label: dflt.models?.find((m) => m.id === model)?.label ?? null, perm,
    effort: meta.effort ?? o.model_reasoning_effort ?? dflt.effort,
    fast: tier ? ["fast", "priority"].includes(tier) : Boolean(dflt.fast), used: meta.used ?? null, window: meta.window ?? null };
}

// An effort level as the person reads it: "xhigh" -> "Extra high". The CLIs still get the raw value.
const LEVELS = { off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", persistent: "Persistent", ultra: "Ultra", auto: "Auto", none: "None" };
export function levelName(e) {
  return e ? LEVELS[e] ?? e[0].toUpperCase() + e.slice(1) : null;
}

// "Claude Code · Opus 5.5 · High · Fast"
export function line(c) {
  if (!c) return "";
  return [NAMES[c.agent], c.label ?? modelName(c.model), levelName(c.effort), c.fast ? "Fast" : null].filter(Boolean).join(" · ");
}

// How full the context window is: "38% context", or null.
export function contextWords(c) {
  if (!c?.used || !c.window) return null;
  return `${Math.min(100, Math.round((c.used / c.window) * 100))}% context`;
}

// What the model picker (mods/collie-chat-models, the web's restart.tsx) shows for one agent, as plain data:
// { name, models: [{ id, name, efforts, defaultEffort, fast }], perms }: every model the CLI itself
// lists (Claude Code: its live `list_models`; Codex: model/list), which the picker searches them from.
// There is no vendored fallback: a CLI that lists none leaves only the model that is running.
// `dflt` is that agent's settings (defaults()); `current` its running model, kept in the list.
export function menuFor(agent, dflt, current = null) {
  const efforts = effortsFor(agent);
  const models = (dflt?.models ?? []).map((m) => ({ id: m.id, name: m.label, efforts: m.efforts?.length ? m.efforts : efforts,
    defaultEffort: m.defaultEffort ?? dflt?.effort ?? null, fast: m.fast }));
  // a model typed by id (one the CLI no longer lists) stays in the list while it runs
  if (current && !models.some((m) => m.id === current)) models.unshift({ id: current, name: agent === "claude" ? modelName(current) : current,
    efforts, defaultEffort: dflt?.effort ?? null, fast: false });
  return { name: NAMES[agent], perms: PERMS[agent] ?? [], models };
}

// The levels a model typed by id gets: its agent's usual ones.
export function typedModel(agent, id) {
  return { id, name: agent === "claude" ? modelName(id) : id, efforts: effortsFor(agent), defaultEffort: null, fast: false, typed: true };
}

// The person's picks in the model menus (the window's and the web's alike), in PICKS_FILE under the
// home of the machine the menu runs on: { pinned: ["codex:gpt-6-sol"], recent: [...] }, recent newest first.
export const PICKS_FILE = ".herdr/model-picks.json";
const RECENT = 5;
export const pickKey = (agent, id) => `${agent}:${id}`;
export function parsePicks(text) {
  let d = {};
  try { d = JSON.parse(text || "{}") ?? {}; } catch {}
  const list = (x) => (Array.isArray(x) ? x.filter((k) => typeof k === "string" && k.includes(":")) : []);
  return { pinned: list(d.pinned), recent: list(d.recent).slice(0, RECENT) };
}
// Restarted on it: first among the recent ones.
export function withRecent(picks, key) {
  return { ...picks, recent: [key, ...picks.recent.filter((k) => k !== key)].slice(0, RECENT) };
}
// The star: pinned to the top of its agent's list, or not any more.
export function withPin(picks, key) {
  return { ...picks, pinned: picks.pinned.includes(key) ? picks.pinned.filter((k) => k !== key) : [...picks.pinned, key] };
}

// Every word typed is in the model's name or id somewhere, any case ("op 1m" finds Opus 5.5 · 1M).
export function modelMatches(m, q) {
  const hay = `${m.name ?? ""} ${m.id}`.toLowerCase().replace(/[^a-z0-9.\[\] ]+/g, " ");
  return String(q ?? "").toLowerCase().split(/[^a-z0-9.\[\]]+/).filter(Boolean).every((w) => hay.includes(w));
}

// The model list as the picker shows it: sections of rows, at most CAP rows each (`more` counts the rest).
// Nothing typed: the agent shown (`agent`), its pinned models, then its recent ones, then all the rest in the
// CLI's order. Typed: every agent's matches, an agent to a section (its pinned and recent first), and, for one
// word no model of an agent has as its id, a row per such agent to start it on that id (`typed`).
// Each row: { agent, ...model, pinned }; a section: { key, title, agent, rows, more }.
export const CAP = 200;
export function modelSections(menus, agent, picks, q) {
  picks = picks ?? { pinned: [], recent: [] };
  const query = String(q ?? "").trim();
  const order = (k, models) => {
    const rank = (m) => {
      const key = pickKey(k, m.id), p = picks.pinned.indexOf(key), r = picks.recent.indexOf(key);
      return p >= 0 ? p : r >= 0 ? 1000 + r : 2000;
    };
    return models.map((m, i) => ({ m, i, r: rank(m) })).sort((a, b) => a.r - b.r || a.i - b.i)
      .map(({ m }) => ({ agent: k, ...m, pinned: picks.pinned.includes(pickKey(k, m.id)) }));
  };
  // a pinned or recent model typed by id (no CLI lists it) stays on offer
  const saved = (k) => {
    const models = menus?.[k]?.models ?? [], known = new Set(models.map((m) => m.id));
    const ids = [...new Set([...picks.pinned, ...picks.recent].filter((x) => x.startsWith(`${k}:`)).map((x) => x.slice(k.length + 1)))];
    return [...models, ...ids.filter((id) => !known.has(id)).map((id) => ({ ...typedModel(k, id), typed: false }))];
  };
  const capped = (key, title, k, rows) => ({ key, title, agent: k, rows: rows.slice(0, CAP), more: Math.max(0, rows.length - CAP) });
  if (!query) {
    const rows = order(agent, saved(agent));
    const pinned = rows.filter((r) => r.pinned);
    const recent = rows.filter((r) => !r.pinned && picks.recent.includes(pickKey(agent, r.id)));
    const rest = rows.filter((r) => !r.pinned && !picks.recent.includes(pickKey(agent, r.id)));
    return [
      ...(pinned.length ? [capped("pinned", "Pinned", agent, pinned)] : []),
      ...(recent.length ? [capped("recent", "Recent", agent, recent)] : []),
      ...(rest.length ? [capped("all", pinned.length || recent.length ? "All models" : "Models", agent, rest)] : []),
    ];
  }
  const out = [];
  // the agent shown first, then the others in their usual order
  for (const k of [agent, ...Object.keys(menus ?? {}).filter((x) => x !== agent)]) {
    const m = menus?.[k];
    if (!m) continue;
    const rows = order(k, saved(k).filter((x) => modelMatches(x, query)));
    if (rows.length) out.push(capped(k, m.name, k, rows));
  }
  // one word that could be an id, and no model has it: start any agent on it as typed
  if (/^[\w.\[\]-]{2,60}$/.test(query)) {
    const rows = [agent, ...Object.keys(menus ?? {}).filter((x) => x !== agent)]
      .filter((k) => menus?.[k] && !saved(k).some((m) => m.id === query)).map((k) => ({ agent: k, ...typedModel(k, query), pinned: false }));
    if (rows.length) out.push({ key: "typed", title: "Use the id typed", agent, rows, more: 0 });
  }
  return out;
}

// The picker row that is what runs now (`c` from current()), or the model as it is: the id the
// agent was started with (`--model` takes a list id), else what its log says it runs.
export function rowFor(agent, c) {
  return c?.alias ?? c?.model ?? null;
}

// Flags that are about what to resume, which model, effort or speed: set again by a restart.
const CLAUDE_DROP = new Set(["--model", "--effort", "--settings", "--session-id", "--resume", "-r", "--permission-mode"]);
const CLAUDE_BARE = new Set(["--continue", "-c", "--fork-session", "--dangerously-skip-permissions"]);
// Flags whose next word is their value (so it isn't taken for a first message).
const CLAUDE_VALUE = new Set(["--add-dir", "--mcp-config", "--append-system-prompt", "--system-prompt",
  "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--agent", "--agents", "--plugin-dir",
  "--fallback-model", "--output-format", "--input-format", "--name", "--setting-sources", "--betas", "--debug-file"]);
const CODEX_VALUE = new Set(["-c", "--config", "-m", "--model", "-p", "--profile", "-s", "--sandbox", "-a", "--ask-for-approval",
  "-C", "--cd", "--add-dir", "-i", "--image", "--enable", "--disable", "--local-provider", "--oss"]);
// omp and pi share many flags; these are the ones whose next word is their value, so it isn't
// mistaken for a first message.
const OMP_DROP_VALUE = new Set(["--model", "--thinking", "--service-tier", "--approval-mode",
  "--resume", "-r", "--session", "--restore", "--fork", "--session-id"]);
const OMP_DROP_BARE = new Set(["--auto-approve", "--continue", "-c"]);
export const OMP_VALUE = new Set(["--append-system-prompt", "--system-prompt", "--system-prompt-template", "--provider", "--api-key",
  "--cwd", "--session-dir", "--profile", "--tools", "--skill", "--skills", "--agent-name", "--models", "--mode", "--config",
  "--add-dir", "--smol", "--slow", "--plan", "--preset", "--goal", "--prewalk-into", "--plan-yolo-into", "--provider-session-id",
  "--prompt-cache-key", "--alias", "--max-time", "--warn-cost", "--max-cost", "--model", "--thinking", "--service-tier",
  "--approval-mode", "--session", "--resume", "-r", "--restore", "--fork", "--session-id"]);
const PI_DROP_VALUE = new Set(["--model", "--thinking", "--session-id", "--session", "--resume", "-r", "--fork"]);
const PI_DROP_BARE = new Set(["--continue", "-c", "--last"]);
export const OMP_RESUME_VALUE = new Set(["--resume", "-r", "--session", "--restore", "--fork", "--session-id"]);
export const OMP_RESUME_BARE = new Set(["--continue", "-c"]);
export const PI_RESUME_VALUE = new Set(["--session-id", "--session", "--fork"]);
export const PI_RESUME_BARE = new Set(["--resume", "-r", "--continue", "-c", "--last"]);
export const PI_VALUE = new Set(["--provider", "--model", "--thinking", "--append-system-prompt", "--system-prompt", "--api-key",
  "--mode", "--session-dir", "--agent-dir", "--name", "-n", "--models", "--tools", "-t", "--exclude-tools", "-xt",
  "--extension", "-e", "--skill", "--prompt-template", "--theme", "--use-theme", "--export", "--tui-mode",
  "--session-id", "--session", "--resume", "-r", "--fork"]);

// The old agent's flags worth keeping (permissions, folders, ...), without what is chosen again
// or a first message.
function kept(kind, argv) {
  const out = [];
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (kind === "claude") {
      if (CLAUDE_BARE.has(a)) continue;
      if (CLAUDE_DROP.has(a)) { if (rest[i + 1] && !rest[i + 1].startsWith("-")) i++; continue; }
      if ([...CLAUDE_DROP].some((f) => a.startsWith(f + "="))) continue;
      if (CLAUDE_VALUE.has(a)) { out.push(a, rest[++i]); continue; }
      if (a.startsWith("-")) out.push(a);
    } else if (kind === "codex") {
      if (i === 0 && (a === "resume" || a === "fork")) { if (rest[1] && !rest[1].startsWith("-")) i++; continue; }
      if (a === "--no-daemon" || a === "--dangerously-bypass-approvals-and-sandbox" || a === "--full-auto") continue;
      if (["-m", "--model", "-s", "--sandbox", "-a", "--ask-for-approval"].includes(a)) { i++; continue; }
      if ((a === "-c" || a === "--config") && /^(model|model_reasoning_effort|service_tier)=/.test(rest[i + 1] ?? "")) { i++; continue; }
      if (CODEX_VALUE.has(a)) { out.push(a, rest[++i]); continue; }
      if (a.startsWith("-")) out.push(a);
    } else {
      const dropValue = kind === "omp" ? OMP_DROP_VALUE : PI_DROP_VALUE;
      const dropBare = kind === "omp" ? OMP_DROP_BARE : PI_DROP_BARE;
      const value = kind === "omp" ? OMP_VALUE : PI_VALUE;
      if (dropBare.has(a)) continue;
      if (dropValue.has(a)) { if (rest[i + 1] && !rest[i + 1].startsWith("-")) i++; continue; }
      if ([...dropValue].some((f) => a.startsWith(f + "="))) continue;
      if (value.has(a)) { out.push(a, rest[++i]); continue; }
      if (a.startsWith("-")) out.push(a);
    }
  }
  return out.filter((x) => x !== undefined);
}

// The same agent, model and flags as `argv`, without what resumed a conversation (and without a
// first message), or null when argv resumed none: for a fresh start once that session is gone.
export function freshArgv(kind, argv) {
  argv = argv ?? [];
  const at = argv.findIndex((a, i) => (i === 0 || !a.startsWith("-")) && /^(claude|codex|omp|pi)$/.test(String(a).split("/").pop()));
  if (at < 0) return null;
  const rest = argv.slice(at + 1), out = [argv[at]];
  let resumed = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (kind === "claude") {
      if (a === "--resume" || a === "-r" || a === "--session-id") { resumed ||= a !== "--session-id"; if (rest[i + 1] && !rest[i + 1].startsWith("-")) i++; continue; }
      if (/^--(resume|session-id)=/.test(a)) { resumed ||= a.startsWith("--resume"); continue; }
      if (a === "--continue" || a === "-c") { resumed = true; continue; }
      if (a === "--fork-session") continue;
      if (CLAUDE_VALUE.has(a) || ["--model", "--effort", "--settings", "--permission-mode"].includes(a)) { out.push(a, rest[++i]); continue; }
    } else if (kind === "codex") {
      if (i === 0 && (a === "resume" || a === "fork")) { resumed = true; continue; }
      if (a === "--last") continue;
      if (CODEX_VALUE.has(a)) { out.push(a, rest[++i]); continue; }
    } else {
      const resumeValue = kind === "omp" ? OMP_RESUME_VALUE : PI_RESUME_VALUE;
      const resumeBare = kind === "omp" ? OMP_RESUME_BARE : PI_RESUME_BARE;
      const value = kind === "omp" ? OMP_VALUE : PI_VALUE;
      if (resumeBare.has(a)) { resumed = true; continue; }
      if (resumeValue.has(a)) {
        resumed = true;
        if (rest[i + 1] && !rest[i + 1].startsWith("-")) i++;
        continue;
      }
      if ([...resumeValue].some((f) => a.startsWith(f + "="))) { resumed = true; continue; }
      if (value.has(a)) { out.push(a, rest[++i]); continue; }
    }
    // A word that isn't a flag or a flag's value: the session's id or a first message.
    if (a.startsWith("-")) out.push(a);
  }
  return resumed ? out.filter((x) => x !== undefined) : null;
}

// A resumed conversation already carries its original system prompt; re-passing a large
// --append-system-prompt with --resume makes Claude exit on current builds.
const SYSTEM_PROMPT = new Set(["--append-system-prompt", "--system-prompt"]);
function withoutSystem(flags) {
  const out = [];
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i];
    if (SYSTEM_PROMPT.has(a)) { if (flags[i + 1] && !flags[i + 1].startsWith("-")) i++; continue; }
    if (/^--(?:append-)?system-prompt=/.test(a)) continue;
    out.push(a);
  }
  return out;
}

// How to start the chosen agent: { argv, resume } (resume: argv already continues the session).
// `session`: the old conversation's id when it can be resumed (same agent only).
export function argvFor(pick, old) {
  const same = pick.agent === old.agent;
  const resume = same && Boolean(old.session);
  const keptFlags = same ? kept(pick.agent, old.argv ?? []) : [];
  const flags = resume ? withoutSystem(keptFlags) : keptFlags;
  // An inherited effort the chosen CLI cannot run is left out, as the headless Assistant and
  // task launch paths do; only the chosen CLI's own levels reach its argv.
  const effort = pick.effort && effortChoices(pick.agent).includes(String(pick.effort)) ? pick.effort : null;
  if (pick.agent === "claude") {
    const a = ["claude", ...flags];
    if (pick.model) a.push("--model", pick.model);
    if (effort) a.push("--effort", effort);
    a.push("--settings", JSON.stringify({ fastMode: Boolean(pick.fast) }));
    if (pick.perm === "bypassPermissions") a.push("--dangerously-skip-permissions");
    else if (pick.perm) a.push("--permission-mode", pick.perm === "manual" ? "default" : pick.perm);
    if (resume) return { argv: [...a, "--resume", old.session], resume: true, base: a };
    return { argv: a, resume: false, base: a };
  }
  if (pick.agent === "omp") {
    const a = ["omp", ...flags];
    if (pick.model) a.push(`--model=${pick.model}`);
    if (effort) a.push(`--thinking=${effort}`);
    if (pick.fast !== undefined) a.push(`--service-tier=${pick.fast ? "priority" : "default"}`);
    if (pick.perm === "full") a.push("--auto-approve");
    else if (pick.perm === "auto") a.push("--approval-mode=write");
    else if (pick.perm) a.push("--approval-mode=always-ask");
    if (resume) return { argv: [...a, `--resume=${old.session}`], resume: true, base: a };
    return { argv: a, resume: false, base: a };
  }
  if (pick.agent === "pi") {
    const a = ["pi", ...flags];
    if (pick.model) a.push("--model", pick.model);
    if (effort) a.push("--thinking", effort);
    if (resume) return { argv: [...a, "--session-id", old.session], resume: true, base: a };
    return { argv: a, resume: false, base: a };
  }
  // Codex runs its commands outside hc without --no-daemon (as collie and collie assistant restart add).
  const a = [...flags, "--no-daemon"];
  if (pick.model) a.push("-m", pick.model);
  if (effort) a.push("-c", `model_reasoning_effort="${effort}"`);
  // always said, so Fast off wins over a service_tier in config.toml (default: the standard tier)
  a.push("-c", `service_tier="${pick.fast ? "fast" : "default"}"`);
  if (pick.perm === "full") a.push("--dangerously-bypass-approvals-and-sandbox");
  else if (pick.perm === "read-only") a.push("-s", "read-only", "-a", "on-request");
  else if (pick.perm) a.push("-s", "workspace-write", "-a", "on-request");
  if (same && old.session) return { argv: ["codex", "resume", ...a, old.session], resume: true, base: ["codex", ...a] };
  return { argv: ["codex", ...a], resume: false, base: ["codex", ...a] };
}

// The conversation's id, from its log's file name.
export function sessionOf(kind, path) {
  if (kind === "omp" || kind === "pi") {
    const m = /_([^_/]+)\.jsonl$/.exec(path ?? "");
    return m ? m[1] : null;
  }
  const m = kind === "claude" ? /([0-9a-f-]{36})\.jsonl$/.exec(path ?? "") : /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(path ?? "");
  return m ? m[1] : null;
}

// A copy of the conversation in a new tab beside this one, through the CLI's own fork.
export function forkArgv(kind, argv, session) {
  argv = argv ?? [];
  // The same model, effort and speed as the original.
  let same;
  if (kind === "claude") {
    same = ["--model", "--effort", "--settings"].flatMap((f) => { const v = flag(argv, f); return v ? [f, v] : []; });
  } else if (kind === "omp") {
    const m = flag(argv, "--model"), t = flag(argv, "--thinking"), tier = flag(argv, "--service-tier");
    same = [
      ...(m ? [`--model=${m}`] : []),
      ...(t ? [`--thinking=${t}`] : []),
      ...(tier ? [`--service-tier=${tier}`] : []),
      ...(argv.includes("--auto-approve") ? ["--auto-approve"]
        : flag(argv, "--approval-mode") ? [`--approval-mode=${flag(argv, "--approval-mode")}`] : []),
    ];
  } else if (kind === "pi") {
    const m = flag(argv, "--model"), t = flag(argv, "--thinking");
    same = [
      ...(m ? ["--model", m] : []),
      ...(t ? ["--thinking", t] : []),
    ];
  } else {
    same = (() => {
      const m = flag(argv, "-m", "--model"), o = overrides(argv);
      return [...(m ? ["-m", m] : []), "--no-daemon",
        ...["model_reasoning_effort", "service_tier"].flatMap((k) => (o[k] ? ["-c", `${k}="${o[k]}"`] : []))];
    })();
  }
  const flags = [...kept(kind, argv), ...same];
  if (kind === "claude") return ["claude", ...flags, "--resume", session, "--fork-session"];
  if (kind === "omp") return ["omp", ...flags, `--fork=${session}`];
  if (kind === "pi") return ["pi", ...flags, "--fork", session];
  return ["codex", "fork", ...flags, session];
}
