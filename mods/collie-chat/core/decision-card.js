// Decision Cards live in the Coordinator's chat. Their choices are suggestions for a reply,
// never direct Task or Decision commands.

export function decisionChoices(card) {
  if (!Array.isArray(card?.choices)) return [];
  const options = new Set(card.options ?? []);
  return card.choices.filter((choice) => options.has(choice.option) && typeof choice.label === "string" && choice.label.trim());
}

export function decisionReply(decision, choice = null) {
  const task = decision?.run?.task_ref;
  const lines = [
    `Task：${task ? `@${task}` : "当前 Task"}`,
    `Decision：${decision?.id ?? "当前 Decision"}`,
  ];
  if (decision?.receipt_ref) lines.push(`Receipt：${decision.receipt_ref}`);
  if (!choice) return `${lines.join("\n")}\n\n`;
  lines.push("", `我选择建议「${choice.label}」。`);
  if (choice.description) lines.push(choice.description);
  lines.push("", "请基于当前上下文继续处理；需要我选择时，请更新建议卡片。");
  return lines.join("\n");
}
