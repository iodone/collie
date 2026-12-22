// A skill an agent carries in full: its name, description and path, then its body. The body is
// fixed text in a stable prefix, so it is paid for once and read from cache afterwards. IO only.

import { readFileSync } from "node:fs";

/** The `## Skills` block for one skill file, body included; "" when it is missing or carries no frontmatter. */
export function skillBlock(path: unknown): string {
  if (typeof path !== "string") return "";
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { return ""; }
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const front = match?.[1] ?? "";
  const field = (key: string) => front.split("\n").find((line) => line.startsWith(`${key}:`))?.slice(key.length + 1).trim() ?? "";
  const name = field("name"), description = field("description");
  if (!name || !description) return "";
  const body = (match ? text.slice(match[0].length) : text).trim();
  return `## Skills\n\n- ${name}（${path}）— ${description}\n  全文在下面。\n\n${body}\n`;
}
