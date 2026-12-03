import { replyReference } from "./decision-reply.js";

// Suggestions are ephemeral descriptors. A draft is a human Reply, never a command.
export function suggestionReply(work, suggestion = null) {
  const lines = replyReference(work).split("\n");
  if (!suggestion) return `${lines.join("\n")}\n\n`;
  lines.push("", suggestion.message ?? `我选择建议「${suggestion.label}」。`);
  if (suggestion.description) lines.push(suggestion.description);
  lines.push("", "请基于当前上下文继续处理。");
  return lines.join("\n");
}
