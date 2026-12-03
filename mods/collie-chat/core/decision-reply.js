// References for freeform Replies and render-time Suggestions from Chat and Inbox.
export function replyReference(work, { receipt = undefined, turn = null } = {}) {
  const lines = [];
  const taskRef = work?.task_ref ?? work?.task?.ref;
  if (taskRef) lines.push(`Task：@${taskRef}`);
  const requestId = work?.request_id ?? work?.request?.request_id;
  if (requestId) lines.push(`Request：${requestId}`);
  const receiptRef = receipt === undefined ? work?.receipt?.id ?? work?.request?.receipt_ref : receipt;
  if (receiptRef) lines.push(`Receipt：${receiptRef}`);
  if (turn) lines.push(`Turn：${turn}`);
  return lines.join("\n");
}
