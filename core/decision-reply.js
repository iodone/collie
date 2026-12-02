// The references shared by Decision replies from Chat and Inbox.
export function decisionReference(decision, taskRef, { receipt = null, turn = null } = {}) {
  const lines = [
    `Task：${taskRef ? `@${taskRef}` : "当前 Task"}`,
    `Decision：${decision?.id ?? "当前 Decision"}`,
  ];
  const receiptRef = receipt ?? decision?.receipt_ref;
  if (receiptRef) lines.push(`Receipt：${receiptRef}`);
  if (turn) lines.push(`Turn：${turn}`);
  return lines.join("\n");
}
