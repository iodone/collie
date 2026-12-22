// A skill an agent may read on demand: its name and description now, its body only when it needs
// it. IO only.

import { readFileSync } from "node:fs";

/** The `## Skills` block for one skill file; "" when it is missing or carries no frontmatter. */
export function skillBlock(path: unknown): string {
  if (typeof path !== "string") return "";
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { return ""; }
  const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  const field = (key: string) => front.split("\n").find((line) => line.startsWith(`${key}:`))?.slice(key.length + 1).trim() ?? "";
  const name = field("name"), description = field("description");
  if (!name || !description) return "";
  return `## Skills\n\n- ${name}（${path}）— ${description}\n  需要时按路径读取正文；不用就不读。\n`;
}
