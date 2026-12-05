// Herdr's live terminals. `hc ls` carries no labels, so each live terminal is read once.

import { runtimeJson, type RuntimeRunner } from "../runtime/runner.ts";

type Json = Record<string, any>;

export async function liveTerminals(run: RuntimeRunner): Promise<Json[]> {
  const listed = await runtimeJson(run, "hc", ["ls", "--json"]);
  const out: Json[] = [];
  for (const terminal of listed?.terminals ?? []) {
    const address = terminal?.address;
    if (terminal?.state !== "live" || typeof address !== "string" || !address) continue;
    // A terminal that ends between the list and the read is not ours to judge.
    const full = await runtimeJson(run, "hc", ["get", address, "--json"]).catch(() => null);
    if (full) out.push({ ...terminal, ...full });
  }
  return out;
}
