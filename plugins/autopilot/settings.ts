// Autopilot's fields in the person's settings file: what a space sets itself, and what Everywhere
// sets for the spaces that follow it. IO only; the words are the kernel's.

import { readSettings, writeSettings } from "../state/files.ts";
import type { Json } from "../task/store.ts";

/** Sets Autopilot fields at one level of the settings file (space null: Everywhere's); a value
 *  null unsets it there, so it follows the level above again. Refused on a copy the window pushed
 *  here: the window's machine holds the truth and would put its own back. */
export function writeAutopilot(input: { path: string; space: string | null; values: Json }): void {
  const d = readSettings(input.path);
  if (d.pushed_from) {
    throw new Error("This machine's Shepherdr settings are a copy from the machine whose window sets them: change Autopilot in Settings there.");
  }
  let layer: Json;
  if (input.space) {
    d.spaces ??= {};
    layer = ((d.spaces as Json)[input.space] ??= {});
  } else {
    layer = (d.everywhere ??= {});
  }
  const fields: Json = { ...((layer.autopilot ?? {}) as Json) };
  for (const [key, value] of Object.entries(input.values)) {
    if (value === null) delete fields[key];
    else fields[key] = value;
  }
  if (Object.keys(fields).length > 0) layer.autopilot = fields;
  else delete layer.autopilot;
  if (input.space && Object.keys(layer).length === 0) delete (d.spaces as Json)[input.space];
  d.version = 1;
  writeSettings(input.path, d);
}
