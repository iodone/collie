import { describe, expect, test } from "bun:test";
import { client, CollieError } from "../lib/collie-client.js";

/** A bridge that answers what a test tells it to, and remembers what it was asked. */
function bridge(handler: (argv: string[], count: number) => { code?: number; stdout?: string; stderr?: string }) {
  const seen: string[][] = [];
  const exec = async (_bin: string, argv: string[], _options?: { timeout?: number }) => {
    seen.push(argv);
    return handler(argv, seen.length);
  };
  return { exec, seen };
}

const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
const api = (exec: unknown) => client({ exec, bin: "/app/bin/collie" });

describe("the client a mod talks to the service through", () => {
  test("sends the routes the mods need, and reads their answers", async () => {
    const { exec, seen } = bridge(() => ok({ ok: true }));
    const collie = api(exec);
    expect(await collie.inbox()).toEqual({ ok: true });
    expect(await collie.receipts("MIER-1")).toEqual({ ok: true });
    await collie.reply({ turn_id: "t1", message: "hi", record_only: true });
    await collie.task(["show", "MIER-1", "--folder", "/f", "--json"]);
    expect(await collie.get("/settings/snapshot")).toEqual({ ok: true });
    await collie.post("/settings/space", { space: "s" });
    expect(seen).toEqual([
      ["inbox", "list"],
      ["receipt", "list", "--task", "MIER-1"],
      ["api", "POST", "/reply", "--body", JSON.stringify({ turn_id: "t1", message: "hi", record_only: true })],
      ["task", "show", "MIER-1", "--folder", "/f", "--json"],
      ["api", "GET", "/settings/snapshot"],
      ["api", "POST", "/settings/space", "--body", JSON.stringify({ space: "s" })],
    ]);
  });

  test("a refusal is a refusal, with the service's own words", async () => {
    const { exec } = bridge(() => ({ code: 1, stdout: "", stderr: "error: reply requires turn_id\n" }));
    const error = await api(exec).reply({ message: "x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CollieError);
    expect((error as CollieError).kind).toBe("refused");
    expect((error as CollieError).message).toBe("reply requires turn_id");
  });

  test("a bridge that cannot run the CLI is unreachable, not a refusal", async () => {
    const exec = async () => { throw new Error("no such file or directory: /app/bin/collie"); };
    const error = await api(exec).inbox().catch((e: unknown) => e);
    expect((error as CollieError).kind).toBe("unreachable");
  });

  test("an answer that is not JSON is malformed", async () => {
    const { exec } = bridge(() => ({ code: 0, stdout: "not json", stderr: "" }));
    const error = await api(exec).inbox().catch((e: unknown) => e);
    expect((error as CollieError).kind).toBe("malformed");
    expect((error as CollieError).message).toBe("inbox list answered without JSON (8 chars)");
  });

  test("a runtime error inside the parse is not renamed into a malformed answer", async () => {
    const boom = new Error("out of memory");
    const parse = JSON.parse;
    JSON.parse = () => { throw boom; };
    try {
      const { exec } = bridge(() => ({ code: 0, stdout: "{}", stderr: "" }));
      const error = await api(exec).inbox().catch((e: unknown) => e);
      expect(error).toBe(boom);
    } finally {
      JSON.parse = parse;
    }
  });

  test("a polled reading carries the caller's last hash", async () => {
    const { exec, seen } = bridge((argv) => ok(argv.includes("--if-changed") ? { unchanged: true, hash: argv.at(-1) } : {}));
    const polled = api(exec);
    expect(await polled.inboxChanged("h1")).toEqual({ unchanged: true, hash: "h1" });
    expect(await polled.taskChanged(["list", "--all", "--json"], "h2")).toEqual({ unchanged: true, hash: "h2" });
    expect(seen).toEqual([
      ["inbox", "list", "--if-changed", "h1"],
      ["task", "list", "--all", "--json", "--if-changed", "h2"],
    ]);
  });

  test("Herdr's own exec budget is a timeout, not an unreachable bridge", async () => {
    const exec = async () => {
      throw new Error("`herdr.exec`: /app/bin/collie took longer than 30 s and was stopped");
    };
    const error = await api(exec).inboxChanged("h1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CollieError);
    expect((error as CollieError).kind).toBe("timeout");
    expect((error as CollieError).message).toBe("inbox list --if-changed h1 timed out after 30000 ms");
  });

  test("a timeout is told apart from a refusal, and an idempotent call is retried", async () => {
    let writes = 0;
    const { exec } = bridge((argv) => {
      if (argv[0] !== "api") return { code: 1, stdout: "", stderr: "error: the collie API timed out" };
      // The first write times out; the second answers, as a service that finished anyway.
      writes += 1;
      return writes === 1
        ? { code: 1, stdout: "", stderr: "error: the collie API timed out" }
        : ok({ reply: { turn_id: "t1" }, result: null });
    });
    const collie = api(exec);
    expect(await collie.reply({ turn_id: "t1", message: "hi" })).toEqual({ reply: { turn_id: "t1" }, result: null });
    expect(writes).toBe(2);
    // Not idempotent: one attempt, and the caller is told it timed out.
    const error = await collie.inbox().catch((e: unknown) => e);
    expect((error as CollieError).kind).toBe("timeout");
  });
});
