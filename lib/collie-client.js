// The one door from a mod to Collie's service. A mod can only import files in its own folder, so
// collie-sync copies this into each mod listed in lib/COPIES.
//
// Why a client: every read and write used to be spelled out in each mod — which binary, which
// flags, and what a failure means. That is here now, once.
//
// Why the CLI and not fetch: a mod runs inside the Herdr app, which is sandboxed without network
// access, so a mod's own `fetch` never reaches the service — no socket, no answer, and a panel that
// waits for one. The bridge is the only way out: `exec` runs the installed `collie`, which talks to
// the service itself.

const READ_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 120_000;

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
 * env: { exec, bin, readTimeoutMs, writeTimeoutMs }. `exec` is Herdr's bridge — `exec(command,
 * args, options)` resolving `{ code, stdout, stderr }` and rejecting when it cannot start the
 * program — and `bin` is the installed `collie`. A read gets the bridge's own 30 s budget; a write
 * that may run a Assistant gets more, because cutting it short cannot be undone.
 */
export function client(env = {}) {
  const { exec, bin } = env;
  const readTimeoutMs = env.readTimeoutMs ?? READ_TIMEOUT_MS;
  const writeTimeoutMs = env.writeTimeoutMs ?? WRITE_TIMEOUT_MS;
  if (typeof exec !== "function" || typeof bin !== "string" || bin === "") {
    throw new Error("the client needs Herdr's exec and the path of the collie binary");
  }

  // Herdr's exec bridge words its own budget as "took longer than 30 s and was stopped".
  const timedOut = (text) => /timed out|timeout|took longer than/i.test(text);

  async function run(argv, { idempotent = false, timeout = readTimeoutMs } = {}) {
    const label = argv.join(" ");
    const attempts = idempotent ? 3 : 1;
    let last = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      let result;
      try {
        result = await exec(bin, argv, { timeout });
      } catch (error) {
        // The bridge could not run it: no such binary, an unreachable machine, or its own budget.
        const message = String(error?.message ?? error);
        last = timedOut(message)
          ? new CollieError("timeout", `${label} timed out after ${timeout} ms`)
          : new CollieError("unreachable", `${label}: ${message}`);
        if (last.kind === "timeout" && attempt < attempts - 1) continue;
        throw last;
      }
      if (result?.code !== 0) {
        // The CLI prints the service's own words as `error: …`: a refusal is not a broken bridge.
        const message = String(result?.stderr ?? "").trim().replace(/^error:\s*/, "") || `${label} exited ${result?.code}`;
        last = new CollieError(timedOut(message) ? "timeout" : "refused", message);
        if (last.kind === "timeout" && attempt < attempts - 1) continue;
        throw last;
      }
      try {
        return JSON.parse(result?.stdout ?? "");
      } catch (error) {
        // Only a syntax error is a malformed answer: an exception from the script runtime itself
        // (QuickJS "out of memory") must reach the caller as it is, not be renamed.
        if (!(error instanceof SyntaxError)) throw error;
        const got = String(result?.stdout ?? "");
        throw new CollieError("malformed", `${label} answered without JSON (${got.length} chars)`);
      }
    }
    throw last ?? new CollieError("timeout", `${label} timed out`);
  }

  const write = (argv) => run(argv, { timeout: writeTimeoutMs });
  const writeIdempotent = (argv) => run(argv, { idempotent: true, timeout: writeTimeoutMs });

  return {
    /** The service-owned Inbox projection; never assembled from store files in the UI. */
    inbox: () => run(["inbox", "list"]),
    /** The Inbox projection since `hash` ("" the first read): `{ hash, data }`, or `{ unchanged: true, hash }`. */
    inboxChanged: (hash) => run(["inbox", "list", "--if-changed", hash]),
    receipts: (task) => run(task ? ["receipt", "list", "--task", task] : ["receipt", "list"]),
    /** A human Reply; idempotent by turn_id, so a timeout may be retried. */
    reply: (payload) => writeIdempotent(["api", "POST", "/reply", "--body", JSON.stringify(payload)]),
    /** The atomic Task surface, forwarded to the adapter by the service itself. */
    task: (argv) => run(["task", ...argv]),
    /** A Task reading since `hash` ("" the first read): `{ hash, data }`, or `{ unchanged: true, hash }`. */
    taskChanged: (argv, hash) => run(["task", ...argv, "--if-changed", hash]),
    get: (route) => run(["api", "GET", route]),
    post: (route, payload) => write(["api", "POST", route, "--body", JSON.stringify(payload)]),
  };
}
