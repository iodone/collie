import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, CollieError } from "../lib/collie-client.js";

/** A service that answers what a test tells it to, and remembers what it was asked. */
function serve(handler: (request: Request, count: number) => Response | Promise<Response>) {
  const seen: { method: string; path: string; body: unknown }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json().catch(() => null) : null;
      seen.push({ method: request.method, path: url.pathname + url.search, body });
      return handler(request, seen.length);
    },
  });
  return { server, seen, url: `http://127.0.0.1:${server.port}` };
}

const scratch = (): string => mkdtempSync(join(tmpdir(), "collie-client-"));

/** Builds a value with the browser globals a mod runtime does not have taken away, then gives them back. */
function withoutBrowserGlobals<T>(make: () => T): T {
  const saved = { abort: globalThis.AbortController, timer: globalThis.setTimeout, clear: globalThis.clearTimeout };
  try {
    delete (globalThis as any).AbortController;
    delete (globalThis as any).setTimeout;
    delete (globalThis as any).clearTimeout;
    return make();
  } finally {
    globalThis.AbortController = saved.abort;
    globalThis.setTimeout = saved.timer;
    globalThis.clearTimeout = saved.clear;
  }
}

describe("the client a mod talks to the service through", () => {
  test("finds the endpoint in the service's own api.json", async () => {
    const dir = scratch();
    const { server, url } = serve(() => Response.json({ ok: true }));
    try {
      writeFileSync(join(dir, "api.json"), JSON.stringify({ host: "127.0.0.1", port: server.port }));
      const api = client({ stateDir: dir, readTextFile: async (path: string) => Bun.file(path).text() });
      expect(await api.endpoint()).toBe(url);
      expect(await api.inbox()).toEqual({ ok: true });
    } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
  });

  test("falls back to the default endpoint when api.json is missing or unreadable", async () => {
    const dir = scratch();
    try {
      const api = client({ stateDir: dir, readTextFile: async () => null });
      expect(await api.endpoint()).toBe("http://127.0.0.1:8787");
      writeFileSync(join(dir, "api.json"), "{not json");
      const broken = client({ stateDir: dir, readTextFile: async (path: string) => Bun.file(path).text() });
      expect(await broken.endpoint()).toBe("http://127.0.0.1:8787");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("sends the routes the mods need, and reads their answers", async () => {
    const { server, seen, url } = serve(() => Response.json({ ok: true }));
    try {
      // Point the client at this server the way a mod would after discovery.
      const direct = client({ fetch: (input: any, init: any) => fetch(String(input).replace("http://127.0.0.1:8787", url), init), readTextFile: async () => null });
      expect(await direct.inbox()).toEqual({ ok: true });
      expect(await direct.receipts("MIER-1")).toEqual({ ok: true });
      expect(await direct.receipt("rc_1")).toEqual({ ok: true });
      await direct.reply({ turn_id: "t1", message: "hi", record_only: true });
      await direct.task(["show", "MIER-1", "--json"]);
      expect(seen.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
        "GET /inbox",
        "GET /receipts?task=MIER-1",
        "GET /receipts/rc_1",
        "POST /reply",
        "POST /task",
      ]);
      expect(seen[3].body).toEqual({ turn_id: "t1", message: "hi", record_only: true });
      expect(seen[4].body).toEqual({ argv: ["show", "MIER-1", "--json"] });
    } finally { server.stop(true); }
  });

  test("a refusal is a refusal, with the service's own words", async () => {
    const { server, url } = serve(() => Response.json({ error: "reply requires turn_id" }, { status: 400 }));
    try {
      const api = client({ fetch: (input: any, init: any) => fetch(String(input).replace("http://127.0.0.1:8787", url), init), readTextFile: async () => null });
      const error = await api.reply({ message: "x" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CollieError);
      expect((error as CollieError).kind).toBe("refused");
      expect((error as CollieError).message).toBe("reply requires turn_id");
    } finally { server.stop(true); }
  });

  test("a timeout is told apart from a refusal, and an idempotent call is retried", async () => {
    let calls = 0;
    const { server, url } = serve(async (request) => {
      // A read never answers: that is the timeout a caller has to be able to tell apart.
      if (new URL(request.url).pathname === "/inbox") return await new Promise<Response>(() => {});
      calls += 1;
      // The first write never answers either; the second one does, as a service that finished anyway.
      if (calls === 1) return await new Promise<Response>(() => {});
      return Response.json({ reply: { turn_id: "t1" }, result: null });
    });
    try {
      const api = client({
        fetch: (input: any, init: any) => fetch(String(input).replace("http://127.0.0.1:8787", url), init),
        readTextFile: async () => null, timeoutMs: 150,
      });
      // Idempotent: the retry returns the first attempt's result rather than repeating the work.
      expect(await api.reply({ turn_id: "t1", message: "hi" })).toEqual({ reply: { turn_id: "t1" }, result: null });
      expect(calls).toBe(2);

      // Not idempotent: one attempt, and the caller is told it timed out.
      const error = await api.get("/inbox", { timeout: 100 }).catch((e: unknown) => e);
      expect((error as CollieError).kind).toBe("timeout");
    } finally { server.stop(true); }
  });

  test("a runtime without AbortController or timers still gets its answers", async () => {
    // A mod runtime is not a browser: it has neither, and a client that assumes them throws on the
    // first request and leaves the panel empty.
    let release = () => {};
    const answered = new Promise<void>((resolve) => { release = resolve; });
    const { server, url } = serve(async (request) => {
      if (new URL(request.url).pathname === "/inbox") {
        // The service answers only when the test says so, so nothing here depends on how fast a
        // response comes — and a client with no timer has no deadline of its own to fire.
        await answered;
        return Response.json({ ok: true });
      }
      return Response.json({ error: "no such task" }, { status: 404 });
    });
    const inits: any[] = [];
    const api = withoutBrowserGlobals(() => client({
      fetch: (input: any, init: any) => { inits.push(init); return fetch(String(input).replace("http://127.0.0.1:8787", url), init); },
      readTextFile: async () => null,
    }));
    try {
      const pending = api.inbox();
      release();
      expect(await pending).toEqual({ ok: true });
      // Nothing to cancel with, so nothing is handed a signal.
      expect(inits[0].signal).toBeUndefined();
      // And a refusal is still told apart from an unreachable service.
      const error = await api.receipts("NOPE").catch((e: unknown) => e);
      expect((error as CollieError).kind).toBe("refused");
      expect((error as CollieError).message).toBe("no such task");
    } finally { server.stop(true); }
  });

  test("a service that is not there is unreachable, not a refusal", async () => {
    const api = client({ fetch: (input: any, init: any) => fetch(String(input).replace("http://127.0.0.1:8787", "http://127.0.0.1:1"), init), readTextFile: async () => null });
    const error = await api.inbox().catch((e: unknown) => e);
    expect((error as CollieError).kind).toBe("unreachable");
  });
});
