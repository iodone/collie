// Running a command for the service: hc, herdr-app, git, magick, tar. IO only.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

type Json = Record<string, any>;

export type RuntimeRunner = (file: string, args: string[], options?: {
  cwd?: string; env?: Record<string, string>; unset?: string[];
}) => Promise<string>;

export const defaultRuntimeRunner: RuntimeRunner = async (file, args, options) => {
  try {
    const { stdout } = await execFileAsync(file, args, {
      maxBuffer: 4 * 1024 * 1024,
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
    const detail = [error instanceof Error ? error.message : String(error),
      typeof stdout === "string" ? stdout.trim() : "",
      typeof stderr === "string" ? stderr.trim() : ""]
      .filter(Boolean).join("\n");
    throw new Error(detail);
  }
};

export async function runtimeJson(run: RuntimeRunner, file: string, args: string[]): Promise<Json> {
  return JSON.parse(await run(file, args) || "{}");
}
