/** Whether a command can be started here at all: it may be missing, not merely failing. */
export function canRun(command: string, args: string[] = []): boolean {
  try {
    return Bun.spawnSync([command, ...args]).exitCode === 0;
  } catch {
    return false;
  }
}
