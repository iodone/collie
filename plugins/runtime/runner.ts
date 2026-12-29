// Running a command for the service: hc, herdr-app, git, magick, tar. IO only.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

type Json = Record<string, any>;

export type RuntimeRunner = (file: string, args: string[], options?: {
  cwd?: string; env?: Record<string, string>; unset?: string[]; timeoutMs?: number;
}) => Promise<string>;

const DEFAULT_TIMEOUT_MS = 60_000;

/** A remote `hc exec --timeout N` carries its own deadline; leave it a moment to answer. */
function timeoutOf(args: string[]): number {
  const separator = args.indexOf("--");
  const own = separator >= 0 ? args.slice(0, separator) : args;
  const at = own.indexOf("--timeout");
  if (at >= 0) {
    const seconds = Number(own[at + 1]);
    if (Number.isFinite(seconds) && seconds > 0) return (seconds + 5) * 1000;
  }
  return DEFAULT_TIMEOUT_MS;
}

export const defaultRuntimeRunner: RuntimeRunner = async (file, args, options) => {
  const timeoutMs = options?.timeoutMs ?? timeoutOf(args);
  try {
    const { stdout } = await execFileAsync(file, args, {
      maxBuffer: 4 * 1024 * 1024,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      ...(options?.env || options?.unset ? {
        env: Object.fromEntries(Object.entries({ ...process.env, ...(options.env ?? {}) })
          .filter(([key]) => !(options.unset ?? []).includes(key))),
      } : {}),
    });
    return stdout;
  } catch (error) {
    const stdout = error && typeof error === "object" && "stdout" in error ? error.stdout : null;
    const stderr = error && typeof error === "object" && "stderr" in error ? error.stderr : null;
    const timedOut = error && typeof error === "object"
      && (("killed" in error && Boolean(error.killed)) || ("code" in error && error.code === "ETIMEDOUT"));
    const detail = [timedOut ? `command ${file} timed out after ${timeoutMs}ms` : error instanceof Error ? error.message : String(error),
      typeof stdout === "string" ? stdout.trim() : "",
      typeof stderr === "string" ? stderr.trim() : ""]
      .filter(Boolean).join("\n");
    throw new Error(detail);
  }
};

export async function runtimeJson(run: RuntimeRunner, file: string, args: string[]): Promise<Json> {
  return JSON.parse(await run(file, args) || "{}");
}
