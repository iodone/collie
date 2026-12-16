// Whether this is the account's own environment, as the vendored command decides before it touches
// herdr-app or hc: a changed HOME, HERDR_APP_HOME, HC_SESSION or HC_SOCKET means it is not.

import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

const same = (a: string, b: string): boolean => {
  try { return realpathSync(a) === realpathSync(b); } catch { return a === b; }
};

const realHome = (): string => {
  try { return userInfo().homedir; } catch { return process.env.HOME ?? ""; }
};

/** Why this environment isn't the account's own, or null when it is. */
export function notReal(env: Record<string, string | undefined> = process.env): string | null {
  const home = realHome();
  if (env.HOME && !same(env.HOME, home)) return `HOME is ${env.HOME}, not ${home}`;
  const app = env.HERDR_APP_HOME;
  if (app && !same(app, join(home, ".config", "herdr-app"))) return `HERDR_APP_HOME is ${app}`;
  if (env.HC_SESSION !== undefined && env.HC_SESSION !== "" && env.HC_SESSION !== "default") return `HC_SESSION is ${env.HC_SESSION}`;
  const sock = env.HC_SOCKET;
  if (sock) {
    const own = [env.HC_TERMINAL_SOCKET, `/run/user/${process.getuid?.() ?? 0}/herdr-core/default.sock`].filter((value): value is string => Boolean(value));
    if (!own.some((value) => same(sock, value))) return `HC_SOCKET is ${sock}`;
  }
  return null;
}
