import { describe, expect, test } from "bun:test";
import { vendorPresent } from "./vendor.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { healthLines, judge, metersWords, stuckRows, tagged, topRows, type Json } from "../kernel/home.ts";
import { storeRoot } from "../plugins/task/store.ts";
import { homeCommand, homePass } from "../service/flows/home.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

// Home: what changed on a home machine since it was last told. This test runs the vendored command
// on fixed reports (test/vendor-home.py) and compares the ported judging and lines with it, then
// drives the round.
// The vendored command's answer for fixed inputs, where it can be run: without it these
// comparisons are skipped (npm run test:baseline runs them).
const vendor = vendorPresent ? JSON.parse(spawnSync("python3", [new URL("./vendor-home.py", import.meta.url).pathname], {
  cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}).stdout) : {};
const NOW = vendor.now as number;

const HEALTH: Json = {
  at: NOW, cores: 8, load: 14, cpu: 175, mem_total: 1, mem_used: 1, memory: 95, disk: 92,
  disks: [{ path: "/", pct: 92, free_gb: 40 }, { path: "/tmp", pct: 10, free_gb: 90 }],
};
const CALM: Json = { ...HEALTH, load: 1, cpu: 13, memory: 50, disk: 50 };
const REP: Json = {
  health: HEALTH, top: { memory: ["node 2.1 GB (pid 5)"], cpu: ["node 80% (pid 5)"] },
  stuck: [
    { pid: 5, name: "node", args: "node build", hours: 2.5, share: 0.98, start: NOW / 1000 - 9000 },
    { pid: 6, name: "pytest", args: "pytest -x", hours: 1, share: 0.95, start: NOW / 1000 - 3600 },
  ],
  worktrees: [
    { path: "~/wt/repo/task-1", task: "FOLD-1", state: "done", days: 3, dirty: true },
    { path: "~/wt/repo/orphan", task: null, state: null, days: null, dirty: false },
  ],
};
const ROWS: Json[] = [
  { pid: 5, name: "node", args: "node build", up: 9000, cpu_s: 8800, cpu: 98, rss: 2 * 2 ** 30 },
  { pid: 6, name: "pytest", args: "pytest -x", up: 3600, cpu_s: 3400, cpu: 95, rss: 512 * 2 ** 20 },
  { pid: 7, name: "vim", args: "vim notes.md", up: 600, cpu_s: 3, cpu: 0.5, rss: 64 * 2 ** 20 },
];

describe.skipIf(!vendorPresent)("what changed on a home machine", () => {
  test("its meters, its tags and its judging are the vendored command's", () => {
    expect({ busy: metersWords(HEALTH), calm: metersWords(CALM) }).toEqual(vendor.meters_words);
    expect({
      plain: tagged("herdr-health", 'a <b> & "c"', { machine: "", event: "x" }),
      none: tagged("herdr-overview", "text", { machine: null, space: "Shop" }),
    }).toEqual(vendor.tagged);
    const over = judge({}, HEALTH, NOW);
    const held = judge(over[0], HEALTH, NOW);
    const late = judge({ ...over[0], cpu: { since: NOW - 200_000 } }, HEALTH, NOW);
    expect({ over, held, late }).toEqual(vendor.judge);
    expect(stuckRows(ROWS, NOW, 0)).toEqual(vendor.stuck);
    expect(topRows(ROWS)).toEqual(vendor.top);
  });

  test("the lines it is told, once, and again when a meter comes back, are the vendored command's", () => {
    const st: Json = {};
    const first = healthLines(null, REP, st, NOW);
    const again = healthLines(null, REP, st, NOW);
    const back = healthLines(null, { ...REP, health: CALM, stuck: [], worktrees: [] }, st, NOW);
    const st2: Json = {};
    const vm = healthLines("vm-b", REP, st2, NOW);
    expect({ first, again, back, vm, state: st, state_vm: st2 }).toEqual(vendor.health_lines);
    // A first look says what is over its limit and what is stuck, in tagged lines.
    expect(first.map(([line]) => line.match(/event="([^"]+)"/)![1])).toEqual(["memory-over", "disk-over", "stuck", "worktrees"]);
    expect(first[0][0]).toContain("Inspect the machine before changing tasks.");
  });
});

describe.skipIf(!vendorPresent)("the home round", () => {
  const sandbox = () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-home-"));
    mkdirSync(join(dir, "tasks"), { recursive: true });
    const appHome = join(dir, "herdr-app");
    mkdirSync(join(appHome, "mods"), { recursive: true });
    return { root: storeRoot(join(dir, "tasks")), dir, appHome, home: join(dir, "home") };
  };

  test("a machine's health news goes to its home Assistant, and each machine's task news to the main one", async () => {
    const { root, dir, appHome, home } = sandbox();
    try {
      mkdirSync(home, { recursive: true });
      const sent: string[][] = [];
      const assistant = { address: "c1", state: "live", turn: 4, template: "coordinator", status: { state: "idle" }, foreground: { name: "claude" }, labels: { "herdr.space": "sp0", "herdr.role": "coordinator" } };
      const run: RuntimeRunner = async (file, args) => {
        if (file === "herdr-app") return JSON.stringify({ spaces: [{ id: "sp0", name: "Home", folder: home, machine: null }] });
        if (args[0] === "machine") return JSON.stringify({ machines: [{ name: "vm-b", state: "connected" }] });
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.role=coordinator") ? [assistant] : [] });
        if (args[0] === "get") return JSON.stringify(args[1] === "c1" ? assistant : { state: "dead" });
        if (args[0] === "exec") {
          // Another machine's facts, and its news.
          return JSON.stringify({
            home: "/home/me", at: NOW, space: "sp1", assistant: "t3", health: HEALTH,
            top: REP.top, stuck: REP.stuck, worktrees: REP.worktrees,
            news: [{ at: NOW - 5000, space: "sp1", folder: "shop", to: "t3", lines: ['<herdr-news task="SHOP-4" event="ready">SHOP-4 is ready: Ship it · For AGENTS.md: use pnpm</herdr-news>'] }],
          });
        }
        sent.push(args);
        return "";
      };
      // The news this machine's own pass logged, which the round reads as the main machine's.
      writeFileSync(join(root.dir, ".newslog.json"), JSON.stringify([
        { at: NOW - 4000, space: "sp0", folder: "home", to: "c1", lines: ['<herdr-news task="HOME-1" event="ready">HOME-1 is ready: Fix the roof</herdr-news>'] },
      ]));
      // vm-b has a home Assistant of its own (its own setting; unset, only this computer has one).
      const options = { root, cfg: { machines: { "vm-b": { home: true } } }, now: NOW, run, home, appHome, worktrees: join(dir, "worktrees"), screen: async () => "" };
      const report: Json = {};
      await homePass({ ...options, report });
      // This machine's own news is its own (it had them); the other machine's goes to the overview.
      // Its own Assistant isn't live: its lines wait in the outbox for a later round.
      const lines = sent.filter((call) => call[0] === "send").map((call) => call[2]);
      expect(lines.length).toBe(1);
      const toMain = lines[0];
      // Its space is named by the window's list when it knows it, else by the folder the news carries.
      expect(toMain).toContain('<herdr-overview machine="vm-b" space="shop" task="SHOP-4" event="ready">vm-b · shop: SHOP-4 is ready: Ship it</herdr-overview>');
      expect(toMain).not.toContain("For AGENTS.md");
      expect(toMain).toContain('event="health"');
      expect(report.home?.map((x: Json) => x.to)).toEqual(["c1"]);
      // Its own health lines wait for its Assistant: two meters over, the stuck processes, the worktrees.
      const waiting = JSON.parse(readFileSync(join(root.dir, ".home.json"), "utf8")).outbox as Json[];
      expect(waiting.map((x) => x.to)).toEqual(["home:vm-b", "home:vm-b", "home:vm-b", "home:vm-b"]);
      expect(waiting.map((x) => String(x.line).match(/event="([^"]+)"/)![1])).toEqual(["memory-over", "disk-over", "stuck", "worktrees"]);
      // A round within the minute says nothing new.
      const second: Json = {};
      await homePass({ ...options, now: NOW + 1000, report: second });
      expect(second.home).toBeUndefined();
      expect(JSON.parse(readFileSync(join(root.dir, ".home.json"), "utf8")).machines.local.assistant).toBe("c1");

      // What the home Assistant asks: its role and the machine now.
      const shown = await homeCommand({ ...options, args: ["show"] });
      expect(shown.view).toMatchObject({ home: false, on: true });
      expect(shown.text).toContain("Now: CPU");
      // --news-only with a --since: the news log after it, and none of the machine's facts.
      const facts = await homeCommand({ ...options, args: ["report", "--spaces", JSON.stringify([["sp0", home]]), "--news-only", "--since", "0"] });
      expect(facts.view.space).toBe("sp0");
      expect(facts.view.health).toBeUndefined();
      expect(facts.view.news).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
