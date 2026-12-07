// Model discovery asks the agent CLIs themselves, over their own stdin/stdout protocols. These
// tests stand in for `codex app-server` and `claude` on PATH: each records what it was asked and
// answers the way the real CLI does.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { MODEL_DISCOVERY } from "../lib/model-discovery.js";

const bases: string[] = [];

afterEach(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

/** A stand-in CLI: it logs every request it is sent and answers `reply` once it has seen them all.
 *  With `silent`, it says nothing at all and exits, the way a CLI that is not there behaves. */
function fakeCli(name: string, body: string, silent = false): { bin: string; log: string } {
  const base = mkdtempSync(join(tmpdir(), "collie-models-"));
  bases.push(base);
  const bin = join(base, name);
  const log = join(base, `${name}.log`);
  if (silent) {
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);
    return { bin, log };
  }
  writeFileSync(bin, `#!/usr/bin/env bun
const log = ${JSON.stringify(log)};
const reply = ${JSON.stringify(body)};
const seen = [];
const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffer = "";
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    const event = JSON.parse(line);
    seen.push(event.method ?? event.request?.subtype ?? event.type);
    await Bun.write(log, JSON.stringify(seen));
    if (reply && (event.id === 2 || event.type === "control_request")) console.log(reply);
  }
}
`);
  chmodSync(bin, 0o755);
  return { bin, log };
}

async function discover(kind: string, cli: { bin: string; log: string }) {
  const child = Bun.spawn([process.execPath, "-e", MODEL_DISCOVERY, kind], {
    env: { ...process.env as Record<string, string>, PATH: `${join(cli.bin, "..")}:${process.env.PATH ?? ""}` },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { out, err, code, seen: existsSync(cli.log) ? JSON.parse(readFileSync(cli.log, "utf8")) as string[] : [] };
}

const codexReply = JSON.stringify({
  jsonrpc: "2.0", id: 2,
  result: {
    data: [
      { id: "gpt-5", displayName: "GPT-5", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], defaultReasoningEffort: "high", serviceTiers: ["fast"] },
      { id: "o3", supportedReasoningEfforts: [] },
    ],
  },
});

const claudeReply = JSON.stringify({
  type: "control_response",
  response: { response: { models: [{ value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["low", "high"] }, { value: "opus" }] } },
});

describe("model discovery", () => {
  test("codex answers its own model list", async () => {
    const { out, code, seen } = await discover("codex", fakeCli("codex", codexReply));
    expect(code).toBe(0);
    expect(seen).toEqual(["initialize", "initialized", "model/list"]);
    expect(JSON.parse(out)).toEqual([
      { id: "gpt-5", label: "GPT-5", efforts: ["low", "high"], defaultEffort: "high", fast: true },
      { id: "o3", label: "o3", efforts: [], defaultEffort: null, fast: false },
    ]);
  }, 20_000);

  test("claude answers its own model list", async () => {
    const { out, code, seen } = await discover("claude", fakeCli("claude", claudeReply));
    expect(code).toBe(0);
    expect(seen).toEqual(["list_models"]);
    expect(JSON.parse(out)).toEqual([
      { id: "sonnet", label: "Sonnet", efforts: ["low", "high"], defaultEffort: null, fast: false },
      { id: "opus", label: "opus", efforts: [], defaultEffort: null, fast: false },
    ]);
  }, 20_000);

  test("a CLI that says nothing leaves the config's models alone", async () => {
    const { out, code } = await discover("codex", fakeCli("codex", "", true));
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual([]);
  }, 20_000);

  test("a model without an id is not a model list", async () => {
    const { code, out } = await discover("codex", fakeCli("codex", JSON.stringify({ jsonrpc: "2.0", id: 2, result: { data: [{ displayName: "nameless" }] } })));
    expect(code).not.toBe(0);
    expect(out.trim()).toBe("");
  }, 20_000);
});
