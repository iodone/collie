// Supervisor entry for launchd/systemd: runs service/main.ts and turns any raw stdout/stderr it
// emits into the same JSONL sink. The service itself logs structurally through createLogger; this
// wrapper exists so startup/import failures never need a second log file.

import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { createLogger } from "./log.ts";

function stateDir(env: Record<string, string | undefined> = process.env): string {
  const chosen = env.COLLIE_STATE_DIR || env.HERDR_INBOX_STATE;
  if (!chosen) return join(homedir(), ".local", "state", "collie");
  const expanded = chosen === "~" ? homedir() : chosen.startsWith("~/") ? join(homedir(), chosen.slice(2)) : chosen;
  return resolve(expanded);
}

const state = stateDir();
const logger = createLogger(state, { source: "service", surface: "service", component: "service.runner" });
const main = process.env.COLLIE_SERVICE_ENTRY || join(import.meta.dir, "main.ts");

const child = Bun.spawn([process.execPath, main], {
  stdin: "ignore",
  stdout: "pipe",
  stderr: "pipe",
  env: process.env,
});

const pump = async (stream: ReadableStream<Uint8Array>, streamName: "stdout" | "stderr") => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const emit = (line: string) => {
    if (!line) return;
    if (streamName === "stderr") logger.warn("service.raw_stderr", { msg: line, stream: streamName });
    else logger.info("service.raw_stdout", { msg: line, stream: streamName });
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let at = buffer.indexOf("\n");
    while (at >= 0) {
      emit(buffer.slice(0, at).replace(/\r$/, ""));
      buffer = buffer.slice(at + 1);
      at = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer) emit(buffer.replace(/\r$/, ""));
};

const pumps = Promise.all([pump(child.stdout, "stdout"), pump(child.stderr, "stderr")]);
const stop = (signal: NodeJS.Signals) => {
  try { child.kill(signal); } catch { /* already gone */ }
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

const code = await child.exited;
await pumps;
const signal = child.signalCode;
if (signal === "SIGTERM" || signal === "SIGINT") {
  logger.info("service.stopped", { msg: `collie service stopped (${signal})`, code, signal });
  process.exit(0);
}
if (code !== 0 || signal) {
  const message = `collie service exited with code ${code}${signal ? ` (signal ${signal})` : ""}`;
  logger.crash("service.exited", new Error(message), { level: "fatal", component: "service.runner", code, signal });
  process.exit(code && code > 0 ? code : 1);
}
process.exit(0);
