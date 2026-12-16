import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadScenario, runScenario } from "./effects/harness.ts";
import { serviceRun } from "./effects/service-runner.ts";

// The task layer has to leave the six effects docs/SERVICE-STRUCTURE.md §3 names, and it has to
// leave exactly the trace test/effects/golden holds for the same scenario: one recorded run per
// scenario, so a change in what a command does shows up as a changed trace.
const DIR = new URL("./effects/", import.meta.url).pathname;
// EFFECTS_UPDATE=1 records the traces again; a recorded trace is a contract, so re-record only
// when what a command leaves changed on purpose, and read the diff.
const UPDATE = process.env.EFFECTS_UPDATE === "1";
const scenarios = readdirSync(join(DIR, "scenarios")).filter((name) => name.endsWith(".json")).sort()
  .map((file) => ({ file, scenario: loadScenario(join(DIR, "scenarios", file)) }));

describe("the task layer's effects", () => {
  for (const { file, scenario } of scenarios) {
    test(`${scenario.name} leaves its recorded trace`, async () => {
      const trace = await runScenario(scenario, serviceRun);
      if (UPDATE) {
        writeFileSync(join(DIR, "golden", file), `${JSON.stringify(trace, null, 2)}\n`);
        return;
      }
      expect(trace).toEqual(JSON.parse(readFileSync(join(DIR, "golden", file), "utf8")));
    }, 30_000);
  }
});
