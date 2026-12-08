import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadScenario, runScenario } from "./parity/harness.ts";
import { serviceRun } from "./parity/service-runner.ts";

// The service's own task layer has to leave the six effects docs/SERVICE-STRUCTURE.md §3 names, and
// it has to leave exactly the trace the vendored layer left for the same scenario: golden/ holds
// those traces, recorded while the vendored layer was still the baseline. Comparing against them
// keeps the ported layer pinned without running the vendored layer.
const DIR = new URL("./parity/", import.meta.url).pathname;
const ported = readdirSync(join(DIR, "scenarios")).filter((name) => name.endsWith(".json")).sort()
  .map((file) => ({ file, scenario: loadScenario(join(DIR, "scenarios", file)) }))
  .filter(({ scenario }) => scenario.ported);

describe("ported task layer", () => {
  for (const { file, scenario } of ported) {
    test(`${scenario.name} leaves the vendored command's trace`, async () => {
      const golden = JSON.parse(readFileSync(join(DIR, "golden", file), "utf8"));
      expect(await runScenario(scenario, serviceRun)).toEqual(golden);
    });
  }
});
