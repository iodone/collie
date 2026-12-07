// Autopilot's state file, read: what applies in a space. IO only; the rules are the kernel's.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { directionOf, everywhereDefault, migrate, resolve, triggerOf } from "../../kernel/autopilot.ts";
import { bare } from "../../kernel/settings.ts";
import type { Json } from "../../kernel/assistant-settings.ts";
import type { StoreRoot } from "../task/store.ts";

/** (on, schedule words, direction) of the space's Autopilot; (false, "", "") when it can't be read. */
export function autopilotOf(input: { root: StoreRoot; space: string | null | undefined; cfg: Json; now: number }): [boolean, string, string] {
  try {
    let d: Json = {};
    try { d = JSON.parse(readFileSync(join(input.root.dir, ".autopilot.json"), "utf8")); } catch { d = {}; }
    if (!d || typeof d !== "object" || Array.isArray(d)) d = {};
    d.spaces ??= {};
    migrate(d);
    const everywhere = (d.everywhere ??= {}) as Json;
    for (const [key, value] of Object.entries(everywhereDefault(input.now))) everywhere[key] ??= value;
    const space = input.space ? bare(input.space) : null;
    const eff = resolve({ d, a: space ? (d.spaces as Json)[space] ?? null : null, space, cfg: input.cfg, now: input.now });
    return [eff.on, triggerOf(eff), directionOf(space, input.cfg)];
  } catch { // never stops a session's start
    return [false, "", ""];
  }
}
