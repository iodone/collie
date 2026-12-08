// The vendored task layer is the baseline the service's own layer is aligned against. Collie's own
// gate does not need it: the suites that compare against it skip where it, or the interpreter it
// needs, is not there, and `npm run test:baseline` runs them on purpose.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { canRun } from "./probe.ts";

export const REPO = join(new URL(".", import.meta.url).pathname, "..");
export const VENDOR = join(REPO, "vendor", "herdr-task");

export const vendorPresent = existsSync(join(VENDOR, "herdr_task", "cli.py")) && canRun("python3", ["-c", "pass"]);
