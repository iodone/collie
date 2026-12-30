// Tags an agent CLI wraps around context it injects into a user message (Claude Code's reminders
// and notices, Codex's instructions, omp's/pi's skills and reminders).
// Shared: this file is the source (lib/COPIES); bun bin/collie-sync copies it into the mods that
// bundle it. Edit here, never a mod copy.
const INJECTED_TAGS = new Set(["skill", "system-notice", "system-reminder", "environment_context",
  "user_instructions", "user_shell_command", "turn_aborted", "subagent_notification", "INSTRUCTIONS",
  "task-notification", "user-memory-input", "user-prompt-submit-hook", "command-message"]);
const isInjectedTag = (name) => INJECTED_TAGS.has(name) || /^(?:local-command-|bash-)/.test(name);

/** Text an agent CLI injected into a user line (context, skills, notices), not the person writing.
 *  Only a whole message made of the CLI's own tag blocks counts, so a brief that merely starts with
 *  a heading like "# AGENTS.md instructions" is still someone's words. */
export function injectedText(text) {
  let rest = String(text ?? "").trim();
  if (!rest) return false;
  // Codex's AGENTS.md item: its heading, then only the CLI's <INSTRUCTIONS> and
  // <environment_context> blocks.
  const heading = /^# AGENTS\.md instructions[^\n]*\n+/.exec(rest);
  if (heading) rest = rest.slice(heading[0].length);
  for (;;) {
    const before = rest;
    const bare = /^<([A-Za-z][\w-]*)\b[^>]*\/>\s*/.exec(rest);
    if (bare && isInjectedTag(bare[1])) { rest = rest.slice(bare[0].length); continue; }
    const block = /^<([A-Za-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1\s*>\s*/.exec(rest);
    if (block && isInjectedTag(block[1])) { rest = rest.slice(block[0].length); continue; }
    if (rest === before) break;
  }
  if (rest === "") return true;
  if (heading) return false;
  // Claude's compaction caveat and interruption marker are the CLI's own whole messages.
  return /^(?:Caveat: The messages below|\[Request interrupted)/.test(rest);
}
