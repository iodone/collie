// A Task's Receipts are its ready delivery records, not terminal output or helper messages.
// Receipt files are the durable source; CollieService owns their ordered projection.

export function receiptMarkdown(text) {
  return String(text ?? " ").replace(/\\n/g, "\n").split("\n").map((line) => `${line}  `).join("\n");
}

export function receiptLabel(receipt) {
  const number = Number(receipt?.number);
  return Number.isInteger(number) && number > 0 ? `Receipt #${number}` : "Receipt";
}

export function receiptTitle(receipt) {
  return String(receipt?.summary ?? receipt?.proof?.title ?? receipt?.id ?? "Receipt");
}

export function receiptProofRefs(receipt) {
  const refs = receipt?.proof?.refs;
  return Array.isArray(refs) ? refs.filter((ref) => typeof ref === "string" && ref) : [];
}
