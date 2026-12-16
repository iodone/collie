import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadScenario, runScenario } from "./effects/harness.ts";
import { serviceRun } from "./effects/service-runner.ts";

// The task layer has to leave the six effects docs/SERVICE-STRUCTURE.md §3 names, and it has to
// leave exactly the trace test/effects/golden holds for the same scenario: one recorded run per
// scenario, so a change in what a command does shows up as a changed trace.
const DIR = new URL("./effects/", import.meta.url).pathname;
const scenarios = readdirSync(join(DIR, "scenarios")).filter((name) => name.endsWith(".json")).sort()
  .map((file) => ({ file, scenario: loadScenario(join(DIR, "scenarios", file)) }));

describe("the task layer's effects", () => {
  for (const { file, scenario } of scenarios) {
    test(`${scenario.name} leaves its recorded trace`, async () => {
      const golden = JSON.parse(readFileSync(join(DIR, "golden", file), "utf8"));
      expect(await runScenario(scenario, serviceRun)).toEqual(golden);
    }, 30_000);
  }
});
