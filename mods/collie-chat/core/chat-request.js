// One Inbox request into a Chat: reveal a Decision or prefill its composer.
export function chatRequest(request, pane, lastRequestAt, now = Date.now()) {
  const at = request?.at;
  if (!request || request.pane !== pane || typeof at !== "number" || !Number.isFinite(at)
    || at === lastRequestAt || now - at >= 10000 || now < at) return null;
  if (request.kind === "decision") {
    const decision = request.decision;
    const id = typeof decision === "string" ? decision : decision?.id;
    if (typeof id !== "string" || !id.trim() || request.text != null) return { at, action: null };
    return { at, action: { kind: "decision", decision: id } };
  }
  if (request.kind === "prefill") {
    const text = String(request.text ?? "").trim();
    if (!text || request.decision != null) return { at, action: null };
    return { at, action: { kind: "prefill", text } };
  }
  return { at, action: null };
}
