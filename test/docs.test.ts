import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const readme = () => readFileSync(new URL("../README.md", import.meta.url), "utf8");
const protocol = () => readFileSync(new URL("../protocol/README.md", import.meta.url), "utf8");
const architecture = () => readFileSync(new URL("../docs/ARCHITECTURE.md", import.meta.url), "utf8");
const collaboration = () => readFileSync(new URL("../docs/COLLABORATION.md", import.meta.url), "utf8");

describe("README implementation claims", () => {
  test("keeps the receipt path, dependencies and Inbox composition accurate", () => {
    const text = readme();
    // The Inbox is Task states and Decisions awaiting a person.
    expect(text.includes("Task 的状态，和待确认的 Decision")).toBe(true);
    expect(text.includes("todo / running / ready / done")).toBe(true);
    // The README says Python is not needed at all.
    expect(text.includes("不需要 Python")).toBe(true);
    expect(text.includes("Python 3.10+")).toBe(false);
    expect(text.includes("Source adapter：仍是代码")).toBe(true);
    expect(text.includes("`Queued`")).toBe(false);
    expect(text.includes("`Merging`")).toBe(false);
  });

  test("the architecture keeps its pending list, and the Ticket body stays a UI label", () => {
    // The gap between the architecture and the code is written down, not dropped.
    expect(architecture()).toContain("待落地");
    // Ticket is a UI label now; the tabs it names are described where the UI is described.
    expect(collaboration()).toContain("Detail、Receipts、Terminal");
  });

  test("protocol narrative includes the Task state machine and current delivery vocabulary", () => {
    const text = protocol();
    expect(text).toContain("Task");
    expect(text).toContain("todo / running / ready / done");
    expect(text).toContain("一个执行状态机");
    expect(text).not.toContain("build/review/merge");
    expect(text).not.toContain("summary/details/proof + 风险");
  });
});
