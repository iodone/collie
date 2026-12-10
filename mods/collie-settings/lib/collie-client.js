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
 * env: { home, readTextFile, fetch, timeoutMs, stateDir, setTimeout, clearTimeout }. A mod passes
 * `home` and `readTextFile` (injected into it) and may leave the rest to the runtime — which is not
 * a browser: a mod runtime has no AbortController, and may have no timers at all. So a deadline is
 * a capability this client detects; without one a call simply waits for the service to answer.
 */
export function client(env = {}) {
  // `typeof` on a name that is not declared is safe, so a capability that is missing never throws.
  const capability = (injected, name) => {
    if (typeof injected === "function") return injected;
    if (typeof globalThis === "object" && typeof globalThis[name] === "function") return globalThis[name];
    return undefined;
  };
  const readTextFile = capability(env.readTextFile, "readTextFile");
  // A runtime may hand `fetch` to a module instead of exposing it as a global.
  const fetchImpl = capability(env.fetch, "fetch") ?? (typeof fetch === "function" ? fetch : undefined);
  const setTimer = capability(env.setTimeout, "setTimeout") ?? (typeof setTimeout === "function" ? setTimeout : undefined);
  const clearTimer = capability(env.clearTimeout, "clearTimeout") ?? (typeof clearTimeout === "function" ? clearTimeout : undefined);
  const Abort = typeof AbortController === "function" ? AbortController : undefined;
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
    if (typeof fetchImpl !== "function") throw new CollieError("unreachable", `${route}: this runtime gives the mod no fetch`);
    const url = `${known ?? await endpoint()}${route}`;
    const attempts = idempotent ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      // Cancelling a request needs an AbortController and a deadline needs a timer. A mod runtime
      // has neither, so each is used only when it is there.
      const controller = Abort ? new Abort() : null;
      let timer = null;
      try {
        const call = fetchImpl(url, {
          method,
          ...(body === null ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
          ...(controller ? { signal: controller.signal } : {}),
        });
        let response;
        if (setTimer) {
          // The loser of the race must not surface later as an unhandled rejection.
          call.catch(() => {});
          response = await Promise.race([
            call,
            new Promise((_, reject) => {
              timer = setTimer(() => {
                controller?.abort();
                reject(new CollieError("timeout", `${route} timed out after ${timeout} ms`));
              }, timeout);
            }),
          ]);
        } else {
          response = await call;
        }
        const payload = await response.json().catch(() => null);
        if (!response.ok) throw new CollieError("refused", payload?.error ?? `${response.status} ${response.statusText}`, payload);
        if (payload === null) throw new CollieError("malformed", `${route} answered without JSON`);
        return payload;
      } catch (error) {
        if (error instanceof CollieError && error.kind !== "timeout") throw error;
        const timedOut = error?.kind === "timeout" || error?.name === "AbortError" || /abort|timeout/i.test(String(error?.message ?? ""));
        if (!timedOut) throw new CollieError("unreachable", `${route}: ${error?.message ?? error}`);
        // An idempotent call may well have finished: its payload says which request it is, so a
        // second attempt returns the first one's result instead of repeating the work.
        if (idempotent && attempt < attempts - 1) continue;
        throw error?.kind === "timeout" ? error : new CollieError("timeout", `${route} timed out after ${timeout} ms`);
      } finally {
        if (timer !== null && clearTimer) clearTimer(timer);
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
