// What one Inbox answer sends to `/reply`. Mod-local: not a shared copy (see lib/COPIES).
//
// `message` is always a string. The service refuses a Reply whose message is not one
// ("reply message must be a string"), and every Inbox option button — Accept, Archive, Drop,
// Later, Rework — used to leave it out, so all of them failed.
export function replyPayload({ work, target, receipt, option = null, message = "" }) {
  const payload = {};
  if (work?.space) payload.space = work.space;
  const requestId = work?.request_id ?? null;
  const taskRef = work?.task_ref ?? target?.ref ?? receipt?.task?.id ?? null;
  const receiptRef = receipt?.id ?? null;
  if (requestId) payload.request_id = requestId;
  if (taskRef) payload.task_ref = taskRef;
  if (receiptRef) payload.receipt_ref = receiptRef;
  if (option) payload.option = option;
  payload.message = option ? "" : message;
  return payload;
}
