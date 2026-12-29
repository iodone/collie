import { describe, expect, test } from "bun:test";
import { spawn } from "../plugins/artifacts/library.ts";
import { defaultRuntimeRunner } from "../plugins/runtime/runner.ts";

describe("runtime commands", () => {
  test("defaultRuntimeRunner kills a hanging command at timeoutMs", async () => {
    const started = Date.now();
    const outcome = await Promise.race([
      defaultRuntimeRunner(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 100 })
        .then(() => "resolved", (error: Error) => `rejected:${error.message}`),
      Bun.sleep(1_000).then(() => "hung"),
    ]);
    expect(outcome).toContain("rejected");
    expect(outcome).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("artifact spawn kills a hanging command at timeoutMs", async () => {
    const started = Date.now();
    const outcome = await Promise.race([
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 100 })
        .then(() => "resolved", (error: Error) => `rejected:${error.message}`),
      Bun.sleep(1_000).then(() => "hung"),
    ]);
    expect(outcome).toContain("rejected");
    expect(outcome).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
