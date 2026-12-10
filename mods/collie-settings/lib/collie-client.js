// The one door from a mod to Collie's service. A mod can only import files in its own folder, so
// collie-sync copies this into each mod listed in lib/COPIES.
//
// Why a client and not the CLI: a mod used to exec `collie …` for every read and write, which
// meant a subprocess per action, a 30 s bridge budget around an operation that may legitimately
// take longer, and a false "not sent" whenever that budget ran out. The client is a plain fetch:
// it can tell "not delivered" from "delivered but slow", and it owns endpoint discovery and
// idempotent retry in one place instead of in every mod.

const DEFAULT_URL = "http://127.0.0.1:8787";
const DEFAULT_TIMEOUT_MS = 30_000;

/** kind: unreachable | timeout | refused | malformed — what a caller has to tell apart. */
export class CollieError extends Error {
  constructor(kind, message, detail = null) {
    super(message);
    this.name = "CollieError";
    this.kind = kind;
    this.detail = detail;
  }
}

/**
 * env: { home, readTextFile, fetch, timeoutMs, stateDir }. A mod passes `home` (injected into it)
 * and may leave the rest to the runtime's own globals.
 */
export function client(env = {}) {
  const readTextFile = env.readTextFile ?? globalThis.readTextFile;
  const fetchImpl = env.fetch ?? globalThis.fetch;
  const timeoutMs = env.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const stateDir = env.stateDir ?? `${env.home ?? ""}/.local/state/collie`;
  let known = null;
  let discovering = null;

  /** Where the service listens: its own api.json, else the default it starts on. */
  async function endpoint() {
    if (known) return known;
    discovering ??= (async () => {
      let url = DEFAULT_URL;
      try {
        const text = await readTextFile?.(`${stateDir}/api.json`);
        const api = text ? JSON.parse(text) : null;
        if (api?.host && api?.port) url = `http://${api.host}:${api.port}`;
      } catch { /* an unreadable api.json is not a reason to refuse: the default is where it starts. */ }
      known = url;
      return url;
    })();
    return discovering;
  }
  // Found once, then used synchronously: a request must not pay an extra hop for discovery.
  const warm = () => { void endpoint(); };

  async function request(method, route, { body = null, idempotent = false, timeout = timeoutMs } = {}) {
    const url = `${known ?? await endpoint()}${route}`;
    const attempts = idempotent ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const response = await fetchImpl(url, {
          method,
          ...(body === null ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
          signal: controller.signal,
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) throw new CollieError("refused", payload?.error ?? `${response.status} ${response.statusText}`, payload);
        if (payload === null) throw new CollieError("malformed", `${route} answered without JSON`);
        return payload;
      } catch (error) {
        if (error instanceof CollieError) throw error;
        const timedOut = error?.name === "AbortError" || /abort|timeout/i.test(String(error?.message ?? ""));
        if (timedOut) {
          // An idempotent call may well have finished: its payload says which request it is, so a
          // second attempt returns the first one's result instead of repeating the work.
          if (idempotent && attempt < attempts - 1) continue;
          throw new CollieError("timeout", `${route} timed out after ${timeout} ms`);
        }
        throw new CollieError("unreachable", `${route}: ${error?.message ?? error}`);
      } finally {
        clearTimeout(timer);
      }
    }
    throw new CollieError("timeout", `${route} timed out`);
  }

  warm();
  return {
    endpoint,
    get: (route, options) => request("GET", route, options),
    post: (route, body, options) => request("POST", route, { ...options, body }),
    /** The service-owned Inbox projection; never assembled from store files in the UI. */
    inbox: () => request("GET", "/inbox"),
    receipts: (task) => request("GET", task ? `/receipts?task=${encodeURIComponent(task)}` : "/receipts"),
    receipt: (id) => request("GET", `/receipts/${encodeURIComponent(id)}`),
    /** A human Reply; idempotent by turn_id, so a timeout may be retried. */
    reply: (payload) => request("POST", "/reply", { body: payload, idempotent: true }),
    /** The atomic Task surface, forwarded to the adapter by the service itself. */
    task: (argv) => request("POST", "/task", { body: { argv } }),
    coordinatorResult: (payload) => request("POST", "/coordinator/result", { body: payload, idempotent: true }),
  };
}
