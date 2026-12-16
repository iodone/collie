/** The spans this process holds, and how. A list is a read-modify-write: two spans over one list
 *  would each save what it read, and the second save would drop the first one's change. The
 *  database makes each save whole, not the span before it, so a conflicting second open is refused
 *  instead of waiting — a service that blocked here would stop answering anything. Two readers
 *  still share a span, as they always did. */
const spans = new Map<string, { write: boolean; count: number; first: string }>();

/** Holds `key` until the function it returns is called, or null while another holds it. */
export function tryAcquireSpan(key: string, write: boolean): (() => void) | null {
  const current = spans.get(key);
  return current && (current.write || write) ? null : acquireSpan(key, write);
}

/** Holds `key` until the function it returns is called. */
export function acquireSpan(key: string, write: boolean): () => void {
  const current = spans.get(key);
  // The refusal names who holds it: a leaked span is otherwise invisible until something is refused.
  if (current && (current.write || write)) {
    throw new Error(`${key} is already locked in this process (held by ${current.first})`);
  }
  const first = current?.first ?? (new Error("acquired").stack ?? "").split("\n").slice(2, 6).map((line) => line.trim()).join(" <- ");
  spans.set(key, { write: current?.write ?? write, count: (current?.count ?? 0) + 1, first });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const now = spans.get(key);
    if (now && --now.count <= 0) spans.delete(key);
  };
}
