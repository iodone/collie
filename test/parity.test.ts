import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadScenario, runVendor } from "./parity/harness";
import { vendorPresent } from "./vendor.ts";

// The golden traces pin what the vendored task layer does today. A command is ported into the
// service by adding its implementation to the harness and asserting the same trace.
// Refresh the baseline with: PARITY_UPDATE=1 bun test test/parity.test.ts

const DIR = new URL("./parity/", import.meta.url).pathname;
const UPDATE = process.env.PARITY_UPDATE === "1";
const scenarios = readdirSync(join(DIR, "scenarios")).filter((name) => name.endsWith(".json")).sort();

describe.skipIf(!vendorPresent)("task layer parity baseline (vendor)", () => {
  for (const file of scenarios) {
    const scenario = loadScenario(join(DIR, "scenarios", file));
    test(scenario.name, async () => {
      const trace = await runVendor(scenario);
      const golden = join(DIR, "golden", file);
      if (UPDATE) {
        writeFileSync(golden, `${JSON.stringify(trace, null, 2)}\n`);
        return;
      }
      expect(existsSync(golden), `${file} has no golden trace: run with PARITY_UPDATE=1`).toBe(true);
      expect(trace).toEqual(JSON.parse(readFileSync(golden, "utf8")));
    }, 30_000);
  }
});
