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

// During installation one side can still be the previous mod. Prefer the new
// request; consume the newer legacy shape only when that request is absent.
export function compatibleChatRequest(current, decision, prefill, pane, lastRequestAt, now = Date.now()) {
  const legacy = decision && (!prefill || decision.at >= prefill.at)
    ? { ...decision, kind: "decision" } : prefill ? { ...prefill, kind: "prefill" } : null;
  const currentResult = chatRequest(current, pane, lastRequestAt, now);
  const legacyResult = chatRequest(legacy, pane, lastRequestAt, now);
  if (!currentResult) return legacyResult;
  if (!legacyResult) return currentResult;
  return currentResult.at >= legacyResult.at ? currentResult : legacyResult;
}
