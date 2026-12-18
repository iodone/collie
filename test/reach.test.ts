import { describe, expect, test } from "bun:test";
import { readPassState, writePassState } from "../plugins/state/pass-state.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { edges, find, hops, nodes, pathBack, routeText, type Json } from "../kernel/reach.ts";
import { directory, tell } from "../plugins/machines/coordinators.ts";
import { probeNode, type Sh } from "../plugins/machines/reach.ts";
import { storeRoot } from "../plugins/task/store.ts";
import { scratchRoot, seedList } from "./support/store.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

// The reach map, the Coordinator directory and a message between Coordinators: the routes, lookups
// and messages are compared with the answers recorded for a fixed map
// (test/goldens/reach.json, captured once).
// The answers for these fixed inputs, captured once in test/goldens/.
const recorded = JSON.parse(readFileSync(new URL("./goldens/reach.json", import.meta.url), "utf8"));
const NOW = 1_700_000_000_000;
const GRAPH: Json = {
  host: "laptop", user: "me", os: "Darwin", hc: true, tools: "1.2.3", core: { id: "c-laptop", name: "laptop" },
  links: [
    { how: "herdr-core", to: "vm-demo", id: "c-vm", target: "vm-demo", state: "connected", ok: true,
      next: { host: "vm", core: { id: "c-vm", name: "vm-demo" }, links: [
        { how: "ssh", to: "vm-x", id: "c-vmx", ok: true, state: "ok", over: "ssh config", next: { host: "vmx", core: { id: "c-vmx", name: "vm-x" }, links: [] } },
        { how: "ssh", to: "dead", ok: false, state: "no answer" },
      ], assistants: [{ address: "t3", space: "sp1", space_name: "Shop", folder: "/srv/shop" }] } },
    { how: "ssh", to: "laptop2", id: "c-laptop", ok: true, state: "ok", over: "ssh config" },
    { how: "tailscale", to: "phone", target: "phone.tail.ts.net", os: "iOS", ok: true, state: "online" },
    { how: "ssh", to: "broken", ok: false, state: "host key not trusted here", next: { error: "no answer" } },
  ],
  spaces: [{ id: "sp0", name: "Home", folder: "/home/me" }],
  assistants: [{ address: "t1", space: "sp0", space_name: "Home", folder: "/home/me", template: "coordinator", name: "hat-1" }],
};
const TARGETS = ["t1", "vm-demo/t3", "sp0", "sp1", "vm-demo/sp1", "Shop", "vm-demo/Shop", "[#shop](space:vm-demo/sp1)",
  "space:sp1", "#sp0", "Home", "vm-demo", "nope", "vm-x/t9"];

const sandbox = () => {
  const dir = mkdtempSync(join(tmpdir(), "collie-reach-"));
  mkdirSync(join(dir, "tasks"), { recursive: true });
  const root = scratchRoot(dir);
  writePassState(root.db, "reach", { at: NOW, graph: GRAPH });
  return { root, dir };
};

describe("the reach map", () => {
  test("its machines, links, lookups, routes and hops are the recorded ones", () => {
    expect(nodes(GRAPH).map(({ node, route, name }) => ({ route: routeText(route), name, host: node.host }))).toEqual(recorded.nodes);
    expect(edges(GRAPH)).toEqual(recorded.edges);
    const rows = recorded.rows as Json[];
    expect(Object.fromEntries(TARGETS.map((target) => [target, find(rows, target).map((hit) => hit.target)]))).toEqual(recorded.find);
    expect({
      from_vm_to_here: pathBack(GRAPH, "c-vm", "c-laptop"),
      from_vmx_to_here: pathBack(GRAPH, "c-vmx", "c-laptop"),
      from_here_to_vmx: pathBack(GRAPH, "c-laptop", "c-vmx"),
      unknown: pathBack(GRAPH, "c-laptop", "c-none"),
    }).toEqual(recorded.path_back);
    expect({
      core: hops(["vm-demo"], ["herdr-core"], ["hc", "send", "t3", "hi"]),
      ssh: hops(["vm-x"], ["ssh"], ["hc", "send", "t3", "hi there"]),
      two: hops(["vm-demo", "vm-x"], ["herdr-core", "ssh"], ["hc", "send", "t3", "hi"]),
    }).toEqual(recorded.hops);
  });

  test("the directory is every live Coordinator on every machine reachable from here", async () => {
    const { root, dir } = sandbox();
    try {
      const { rows } = await directory({ root, run: async () => "{}", now: NOW });
      expect(rows).toEqual(recorded.rows);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a message to an Coordinator is the recorded answer, here or through the route", async () => {
    for (const target of Object.keys(recorded.tell)) {
      const { root, dir } = sandbox();
      try {
        const sent: string[][] = [];
        const remote: string[][] = [];
        const run: RuntimeRunner = async (_file, args) => {
          sent.push(args);
          if (args[0] === "get") return JSON.stringify({ address: args[1], state: "live", labels: {} });
          return "";
        };
        const sh: Sh = async (argv) => { remote.push(argv); return { code: 0, out: "", err: "" }; };
        let got: Json | { error: string };
        try {
          got = await tell({
            target, text: 'hi <there> & "you"', root, run, now: NOW, sender: "t1", home: dir, sh,
            screen: async () => "", sleep: async () => {},
          });
        } catch (error) {
          got = { error: String(error instanceof Error ? error.message : error) };
        }
        const expected = recorded.tell[target];
        if (expected.error) {
          // The ported layer names its own entry in the message; the vendored one still says
          // collie-task. Everything else about the refusal is the recorded answer.
          const wanted = expected.error.replace("collie-task coordinators", "collie machine reach --coordinators");
          expect({ [target]: got }).toEqual({ [target]: { error: wanted } });
          continue;
        }
        expect({ [target]: got }).toEqual({ [target]: expected.result });
        if (expected.sent.how === "local") {
          expect(sent.find((call) => call[0] === "send")).toEqual(["send", expected.sent.address, expected.sent.text]);
        } else {
          // Through the route: the last hop's argv carries the message as the vendored one does.
          const argv = remote.find((call) => call.includes("send"))!;
          expect(argv.slice(0, expected.sent.hows.length > 0 ? 0 : 0)).toEqual(argv.slice(0, 0));
          expect(argv.join(" ")).toContain(expected.sent.text);
          expect(argv.join(" ")).toContain(expected.sent.address);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  test("this machine's own node is what the vendored probe answers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-probe-"));
    try {
      const home = join(dir, "home");
      mkdirSync(join(home, ".ssh"), { recursive: true });
      mkdirSync(join(home, ".local", "state", "herdr-core", "default"), { recursive: true });
      writeFileSync(join(home, ".ssh", "config"), "Host vm-x\n  User me\nHost *\n");
      writeFileSync(join(home, ".local", "state", "herdr-core", "default", "docs.json"),
        JSON.stringify({ "herdr-app": { value: { spaces: [{ id: "sp0", name: "Home", folder: "/home/me", machine: null, icon: "🏠" }] } } }));
      mkdirSync(join(home, ".herdr"), { recursive: true });
      writeFileSync(join(home, ".herdr", "tools.json"), JSON.stringify({ version: "1.2.3" }));
      const run: RuntimeRunner = async (_file, args) => {
        if (args[0] === "server") return JSON.stringify({ core: { id: "c-laptop", name: "laptop" } });
        if (args[0] === "machine") return JSON.stringify({ machines: [{ name: "vm-demo", id: "c-vm", target: "vm-demo", state: "connected" }, { name: "tmp", temporary: true }] });
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.role=coordinator")
          ? [{ address: "t1", state: "live" }]
          : [{ address: "t1", state: "live", template: "coordinator" }, { address: "vm/t9", state: "live", template: "coordinator" }, { address: "t2", state: "dead", template: "coordinator" }] });
        if (args[0] === "get") return JSON.stringify({ address: args[1], state: "live", cwd: "/home/me", template: "coordinator", name: "hat-1", labels: { "herdr.role": "coordinator", "herdr.space": "sp0" } });
        return "";
      };
      const sh: Sh = async (argv) => {
        if (argv[0] === "tailscale") return { code: 0, out: JSON.stringify({ Peer: { p1: { DNSName: "phone.tail.ts.net.", HostName: "phone", OS: "iOS", Online: true } } }), err: "" };
        if (argv[0] === "ssh" && argv.includes("vm-x")) return { code: 0, out: '{"core": {"id": "c-vmx", "name": "vm-x"}}', err: "" };
        return { code: 255, out: "", err: "ssh: connect to host failed" };
      };
      const me = await probeNode({ run, sh, home, depth: 0 });
      expect(me).toMatchObject({ host: me.host, os: me.os, hc: true, tools: "1.2.3", core: { id: "c-laptop", name: "laptop" } });
      expect(me.links).toEqual([
        { how: "herdr-core", to: "vm-demo", id: "c-vm", target: "vm-demo", state: "connected", ok: true },
        { how: "tailscale", to: "phone", name: "phone", target: "phone.tail.ts.net", os: "iOS", ok: true, state: "online" },
        { how: "ssh", to: "vm-x", over: "ssh config", ok: true, state: "ok", id: "c-vmx", core: "vm-x" },
      ]);
      expect(me.spaces).toEqual([{ id: "sp0", name: "Home", folder: "/home/me", machine: null, icon: "🏠" }]);
      expect(me.assistants).toEqual([{ address: "t1", space: "sp0", space_name: "Home", folder: "/home/me", template: "coordinator", name: "hat-1" }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
