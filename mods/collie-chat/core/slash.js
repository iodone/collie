// Slash commands for the "/" list above the message box, the window's chat's and the web app's: the CLIs' own, the
// ones that open a menu in the CLI, and the script that finds the person's own commands and skills on the agent's
// machine. Whatever the person types goes to the agent as typed; this only suggests.
// Shared core: the source is core/slash.js; bin/sync-shared copies it into the mods in lib/COPIES.

export const CLAUDE = [
  ["add-dir", "Add a working folder"], ["agents", "Manage subagents"], ["clear", "Start a new conversation"],
  ["compact", "Summarize the conversation to free context"], ["config", "Open settings"], ["context", "Show context use"],
  ["cost", "Show this session's cost"], ["doctor", "Check the installation"], ["effort", "Set the effort level"],
  ["export", "Export the conversation"], ["fast", "Turn fast mode on or off"], ["help", "Show help"], ["hooks", "Manage hooks"],
  ["init", "Write a CLAUDE.md for this project"], ["login", "Sign in"], ["logout", "Sign out"], ["mcp", "Manage MCP servers"],
  ["memory", "Edit memory files"], ["model", "Choose the model"], ["permissions", "Manage tool permissions"],
  ["plugin", "Manage plugins"], ["resume", "Resume another conversation"], ["review", "Review a pull request"],
  ["rewind", "Go back to an earlier point"], ["status", "Show version, model and account"], ["theme", "Change the theme"],
  ["usage", "Show plan usage"],
];
export const CODEX = [
  ["model", "Choose the model and effort"], ["approvals", "Choose what runs without asking"], ["review", "Review changes"],
  ["new", "Start a new conversation"], ["init", "Write an AGENTS.md for this project"], ["compact", "Summarize the conversation to free context"],
  ["diff", "Show the git diff"], ["mention", "Mention a file"], ["status", "Show session settings and usage"],
  ["mcp", "List MCP tools"], ["resume", "Resume another conversation"], ["fork", "Fork this conversation"],
  ["logout", "Sign out"], ["quit", "Exit Codex"],
];
export const OMP = [
  ["model", "Choose the model"], ["models", "List or search models"], ["thinking", "Set the thinking level"],
  ["effort", "Set the effort level"], ["compact", "Summarize the conversation to free context"],
  ["new", "Start a new conversation"], ["resume", "Resume another conversation"], ["fork", "Fork this conversation"],
  ["clone", "Clone this conversation"], ["tree", "Show the conversation tree"], ["session", "Manage this session"],
  ["sessions", "List sessions"], ["export", "Export the conversation"], ["import", "Import a conversation"],
  ["settings", "Open settings"], ["config", "Open configuration"], ["login", "Sign in"], ["logout", "Sign out"],
  ["quit", "Exit omp"], ["exit", "Exit omp"], ["reload", "Reload the session"], ["copy", "Copy the conversation"],
  ["name", "Name this session"], ["usage", "Show usage"], ["mode", "Change the mode"], ["mcp", "Manage MCP servers"],
  ["agent", "Manage agents"], ["approvals", "Choose what runs without asking"], ["clear", "Start a new conversation"],
  ["context", "Show context use"], ["cost", "Show this session's cost"], ["fast", "Turn fast mode on or off"],
  ["goal", "Start in goal mode"], ["help", "Show help"], ["init", "Write an AGENTS.md for this project"],
  ["memory", "Edit memory files"], ["plan", "Enter plan mode"], ["status", "Show version, model and account"],
  ["tools", "Manage tools"], ["skills", "Manage skills"],
];
export const PI = [
  ["settings", "Open settings"], ["model", "Choose the model"], ["tree", "Show the conversation tree"],
  ["thinking", "Set the thinking level"], ["scoped-models", "Choose models to cycle"], ["export", "Export the conversation"],
  ["import", "Import a conversation"], ["share", "Share this conversation"], ["bug", "Report a bug"],
  ["copy", "Copy the conversation"], ["name", "Name this session"], ["session", "Manage this session"],
  ["changelog", "Show the changelog"], ["hotkeys", "Show keyboard shortcuts"], ["fork", "Fork this conversation"],
  ["clone", "Clone this conversation"], ["trust", "Trust project files"], ["login", "Sign in"], ["logout", "Sign out"],
  ["new", "Start a new conversation"], ["compact", "Summarize the conversation to free context"],
  ["resume", "Resume another conversation"], ["reload", "Reload the session"], ["quit", "Exit pi"],
];
const LISTS = { claude: CLAUDE, codex: CODEX, omp: OMP, pi: PI };
// Commands that open a menu in the CLI when given no arguments.
export const MENU = {
  claude: new Set(["agents", "config", "doctor", "effort", "export", "hooks", "login", "mcp", "memory", "model", "permissions", "plugin", "resume", "rewind", "status", "theme", "usage"]),
  codex: new Set(["model", "approvals", "review", "mention", "resume", "fork", "status", "diff"]),
  omp: new Set(["model", "models", "thinking", "effort", "compact", "resume", "fork", "clone", "tree", "session", "sessions", "export", "import", "settings", "config", "login", "logout", "usage", "mode", "mcp", "agent", "approvals", "clear", "context", "help", "init", "memory", "plan", "status", "tools", "skills"]),
  pi: new Set(["settings", "model", "tree", "thinking", "scoped-models", "export", "import", "session", "fork", "clone", "login", "logout", "new", "compact", "resume", "reload"]),
};

// The person's own commands and skills, on the agent's machine: "name<TAB>description" lines.
export const SCAN = `
cwd="$1"
desc() { awk '/^description:/ { sub(/^description:[[:space:]]*/, ""); if ($0 ~ /^[>|]-?$/ || $0 == "") { getline; sub(/^[[:space:]]+/, "") } gsub(/"/, ""); print substr($0, 1, 90); exit }' "$1" 2>/dev/null; }
for d in "$HOME/.claude/commands" "$cwd/.claude/commands"; do
  [ -d "$d" ] || continue
  find "$d" -name '*.md' 2>/dev/null | while read -r f; do n=\${f#"$d"/}; n=\${n%.md}; printf '%s\\t%s\\n' "$(echo "$n" | tr / :)" "$(desc "$f")"; done
done
for d in "$HOME/.claude/skills" "$cwd/.claude/skills"; do
  for f in "$d"/*/SKILL.md; do [ -f "$f" ] || continue; n=\${f%/SKILL.md}; printf '%s\\t%s\\n' "\${n##*/}" "$(desc "$f")"; done
done
true`;

// SCAN's output as commands: [{ name, about }].
export function scanned(stdout) {
  return String(stdout ?? "").split("\n").filter(Boolean).map((l) => { const [name, about] = l.split("\t"); return { name, about: about || "Your command" }; });
}

// Every command an agent knows, its CLI's first: [{ name, about }]. mine: the person's own (Claude Code only).
export function commandList(kind, mine = []) {
  const list = (LISTS[kind] ?? CLAUDE).map(([name, about]) => ({ name, about }));
  if (kind !== "claude") return list;
  const seen = new Set(list.map((c) => c.name));
  return [...list, ...mine.filter((c) => !seen.has(c.name) && seen.add(c.name))];
}

// The "/word" being typed, when the whole message is one command so far.
export function typing(text) {
  const m = /^\/([\w:.-]*)$/.exec(text);
  return m ? m[1] : null;
}

// Suggestions for what is typed: names that start with it first, then names that contain it.
export function match(list, word) {
  const w = word.toLowerCase();
  const starts = list.filter((c) => c.name.toLowerCase().startsWith(w));
  const has = list.filter((c) => !c.name.toLowerCase().startsWith(w) && c.name.toLowerCase().includes(w));
  return [...starts, ...has].slice(0, 8);
}

export function opensMenu(kind, text) {
  const m = /^\/([\w:-]+)\s*$/.exec(text.trim());
  if (!m) return null;
  if (MENU[kind]?.has(m[1])) return m[1];
  // The CLI completes a prefix to its first match ("/mo" runs /model).
  const all = (LISTS[kind] ?? CLAUDE).map(([n]) => n).filter((n) => n.startsWith(m[1]));
  return all.length && MENU[kind]?.has(all[0]) ? all[0] : null;
}
