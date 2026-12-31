// Codex's PermissionRequest hook: which shell commands are this launch's own (one simple command,
// nothing that expands, redirects or chains), so they need no permission card. Pure.

const WORD = /(?:[\w@%+=:,./-]+|'[^']*'|"(?:[^"\\$`]|\\["\\])*")+/y;
const UNQUOTE = /'([^']*)'|"((?:[^"\\]|\\.)*)"/g;
const PUBLIC_OWN = ["status", "ready", "show", "list"];
const SECRET = ["ask", "run", "list"];

/** Whether a shell command is exactly one of this CLI's own verbs. */
export function ownCommand(text: unknown, browserPath: string | null): boolean {
  if (typeof text !== "string") return false;
  const words: string[] = [];
  const source = text.trim();
  let at = 0;
  while (at < source.length) {
    if (source[at] === " " || source[at] === "\t") {
      at += 1;
      continue;
    }
    WORD.lastIndex = at;
    const match = WORD.exec(source);
    if (!match) return false;
    words.push(match[0].replace(UNQUOTE, (_all, single?: string, double?: string) =>
      (single !== undefined ? single : (double ?? "").replace(/\\(.)/g, "$1"))));
    at = WORD.lastIndex;
  }
  if (words.length >= 3 && words[0] === "collie" && words[1] === "task" && PUBLIC_OWN.includes(words[2])) return true;
  if (words.length >= 2 && words[0] === "collie" && ["alert", "feedback", "log"].includes(words[1])) return true;
  if (browserPath && words.length >= 2 && [browserPath, "herdr-browser"].includes(words[0])) return true;
  return words.length >= 3 && words[0] === "collie" && words[1] === "secret" && SECRET.includes(words[2]);
}

/** The command a hook payload asks about: a shell string, or a tool's argv. */
export function askedCommand(data: unknown): string | null {
  const input = (data as { tool_input?: unknown })?.tool_input;
  const command = input && typeof input === "object" ? (input as { command?: unknown }).command : null;
  if (Array.isArray(command)) {
    // ["bash", "-lc", "<command>"] as some tools pass it.
    return command.length === 3 && ["-c", "-lc"].includes(String(command[1])) ? String(command[2]) : command.map(String).join(" ");
  }
  return typeof command === "string" ? command : null;
}
