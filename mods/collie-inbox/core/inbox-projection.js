// Active Work comes only from Tasks and already-pending Requests. Decision facts are metadata.
const canonical = (value) => (typeof value === "string" || typeof value === "number") && String(value)
  ? String(value)
  : null;
const time = (value) => Date.parse(value ?? "") || 0;
const latest = (rows, field) => [...rows].sort((a, b) => time(b?.[field]) - time(a?.[field])
  || String(b?.id ?? b?.ref ?? "").localeCompare(String(a?.id ?? a?.ref ?? "")))[0] ?? null;

export function projectWork(snapshot = {}) {
  const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
  const requests = Array.isArray(snapshot.requests) ? snapshot.requests : [];
  const decisions = Array.isArray(snapshot.decisions) ? snapshot.decisions : [];
  const receipts = Array.isArray(snapshot.receipts) ? snapshot.receipts : [];
  const replies = Array.isArray(snapshot.replies) ? snapshot.replies : [];
  const works = new Map();
  const ensure = (id) => {
    if (!works.has(id)) works.set(id, { id, task: null, requests: [] });
    return works.get(id);
  };

  for (const task of tasks) {
    const ref = canonical(task?.ref);
    if (!ref) continue;
    const work = ensure(ref);
    work.task = task;
    work.task_ref = ref;
  }
  for (const request of requests) {
    const requestId = canonical(request?.request_id);
    if (!requestId) continue;
    const ref = canonical(request.task_ref);
    const work = ensure(ref ?? requestId);
    work.requests.push(request);
    if (ref) work.task_ref = ref;
  }

  return [...works.values()].map((work) => {
    work.requests.sort((a, b) => time(a.created_at) - time(b.created_at)
      || String(a.request_id).localeCompare(String(b.request_id)));
    const request = work.requests[0] ?? null;
    const taskRef = work.task_ref ?? null;
    const decision = [...decisions].reverse().find((item) =>
      (taskRef && canonical(item?.run?.task_ref) === taskRef)
      || (request?.action_ref && item?.id === request.action_ref.split(":")[0])) ?? null;
    const receipt = request?.receipt_ref
      ? (receipts.find((item) => item?.id === request.receipt_ref && (!taskRef || canonical(item?.task?.id) === taskRef)) ?? null)
      : latest(receipts.filter((item) => taskRef
        ? canonical(item?.task?.id) === taskRef
        : request?.receipt_ref && item?.id === request.receipt_ref), "received_at");
    const finalReplies = replies.filter((message) => {
      const reply = message?.reply;
      if (!reply || !["accept", "archive", "drop"].includes(reply.option)) return false;
      return (taskRef && canonical(reply.task_ref) === taskRef)
        || (request && reply.request_id === request.request_id);
    }).sort((a, b) => time(a.received_at) - time(b.received_at)
      || String(a.id ?? a.ref ?? "").localeCompare(String(b.id ?? b.ref ?? "")));
    const spawn = decision?.actions?.find((action) => action.kind === "spawn_task")?.spawn;
    const title = work.task?.title ?? request?.prompt ?? decision?.title ?? spawn?.title
      ?? decision?.why ?? taskRef ?? work.id;
    return {
      id: work.id,
      task_ref: taskRef,
      request_id: request?.request_id ?? null,
      space: work.task?.space ?? request?.space ?? decision?.space ?? null,
      title: String(title),
      why: work.task?.why ?? request?.prompt ?? decision?.why ?? null,
      task: work.task,
      request,
      requests: work.requests,
      receipt,
      replies: finalReplies,
      decision,
      origin_info: request?.origin_info ?? decision?.origin_info ?? null,
      project: work.task?.project ?? decision?.project ?? spawn?.project ?? null,
      playbook: work.task?.playbook ?? decision?.playbook?.name ?? decision?.playbook ?? null,
    };
  });
}
