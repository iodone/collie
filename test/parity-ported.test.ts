import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { loadScenario, runScenario, vendorRun } from "./parity/harness.ts";
import { serviceRun } from "./parity/service-runner.ts";

// A ported command has to leave the same six effects as the vendored one (docs/SERVICE-STRUCTURE.md §3).
const DIR = new URL("./parity/scenarios/", import.meta.url).pathname;
const ported = readdirSync(DIR).filter((name) => name.endsWith(".json")).sort()
  .map((name) => loadScenario(join(DIR, name))).filter((scenario) => scenario.ported);

describe("ported task layer", () => {
  for (const scenario of ported) {
    test(`${scenario.name} answers exactly what the vendored command answers`, async () => {
      expect(await runScenario(scenario, serviceRun)).toEqual(await runScenario(scenario, vendorRun));
    });
  }
});
