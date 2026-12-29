import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "../plugins/artifacts/library.ts";
import { defaultRuntimeRunner } from "../plugins/runtime/runner.ts";
import { git } from "../plugins/task/worktree.ts";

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

  test("artifact spawn rejects promptly even when a grandchild keeps its pipes open", async () => {
    const started = Date.now();
    const script = `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "inherit" }); setTimeout(() => {}, 5000)`;
    const outcome = await Promise.race([
      spawn(process.execPath, ["-e", script], { timeoutMs: 100 })
        .then(() => "resolved", (error: Error) => `rejected:${error.message}`),
      Bun.sleep(1_000).then(() => "hung"),
    ]);
    expect(outcome).toContain("rejected");
    expect(outcome).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("task git runner kills a SIGTERM-ignoring child at timeoutMs", () => {
    const bin = mkdtempSync(join(tmpdir(), "collie-git-timeout-"));
    const oldPath = process.env.PATH;
    try {
      writeFileSync(join(bin, "git"), "#!/bin/sh\ntrap '' TERM\nexec sleep 5\n");
      chmodSync(join(bin, "git"), 0o755);
      process.env.PATH = `${bin}:${oldPath ?? ""}`;
      const started = Date.now();
      const result = git(bin, ["status"], { timeout: 200 });
      expect(result.ok).toBe(false);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      process.env.PATH = oldPath;
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
