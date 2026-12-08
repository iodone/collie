import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askedCommand, ownCommand } from "../kernel/allow.ts";
import { CollieService } from "../service/main.ts";
import { vendorPresent } from "./vendor.ts";

const vendor = vendorPresent
  ? JSON.parse(spawnSync("python3", [new URL("./vendor-allow.py", import.meta.url).pathname], {
    cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  }).stdout)
  : { own: {} };
const BROWSER = "/usr/local/bin/herdr-browser";

describe("the permission hook", () => {
  test.skipIf(!vendorPresent)("which commands are this launch's own is the vendored command's", () => {
    expect(Object.fromEntries(Object.keys(vendor.own).map((command) => [command, ownCommand(command, BROWSER)]))).toEqual(vendor.own);
    // A tool that passes argv: ["bash", "-lc", "<command>"].
    expect(askedCommand({ tool_input: { command: ["bash", "-lc", "collie task status"] } })).toBe("collie task status");
    expect(askedCommand({ tool_input: { command: ["collie", "task", "status"] } })).toBe("collie task status");
    expect(askedCommand({ tool_input: { command: "collie alert x" } })).toBe("collie alert x");
    expect(askedCommand({ tool_input: {} })).toBeNull();
    expect(askedCommand(null)).toBeNull();
  });

  test("an own command is allowed at once; anything else goes to the chat's card", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-allow-"));
    try {
      const appHome = join(dir, "herdr-app");
      mkdirSync(join(appHome, "mods", "collie-chat"), { recursive: true });
      // The card's hook: it answers what it is asked, marked as chained.
      writeFileSync(join(appHome, "mods", "collie-chat", "ask-hook.sh"),
        "#!/bin/sh\ncat > /dev/null\necho \"{\\\"chained\\\": \\\"$HERDR_ASK_CHAINED\\\"}\"\n");
      // The card's hook is read from Herdr's app home: point it at this test's, never the person's.
      process.env.HERDR_APP_HOME = appHome;
      const service = new CollieService({ stateDir: dir, ruleset: { rules: [] } as never, configDir: join(dir, "config"), workspaces: {} });
      const own = await service.allow({ raw: JSON.stringify({ tool_input: { command: "collie task status" } }), command: "collie-task" });
      expect(JSON.parse(own.out)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
      const other = await service.allow({ raw: JSON.stringify({ tool_input: { command: "rm -rf /" } }), command: "collie-task" });
      expect(JSON.parse(other.out)).toEqual({ chained: "1" });
      // Without a card, and with a payload that isn't JSON: nothing to print, so Codex asks as usual.
      expect((await service.allow({ raw: "not json", command: "collie-task" })).out).toBe("");
      process.env.HERDR_APP_HOME = join(dir, "elsewhere");
      expect((await service.allow({ raw: JSON.stringify({ tool_input: { command: "rm -rf /" } }), command: "collie-task" })).out).toBe("");
      delete process.env.HERDR_APP_HOME;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the collie entry", () => {
  test("it answers from the service, and `vendored` hands it to the vendored command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-entry-"));
    try {
      const seen: { url: string; body: any }[] = [];
      const server = Bun.serve({
        unix: join(dir, "service.sock"),
        fetch: async (request) => {
          const body = await request.json();
          seen.push({ url: new URL(request.url).pathname, body });
          if (new URL(request.url).pathname === "/allow") return Response.json({ out: "ALLOWED" });
          if (new URL(request.url).pathname === "/task") return Response.json("_session-note words");
          return Response.json({ text: "the service's words", ref: "FOLD-1" });
        },
      });
      // Awaited, not spawnSync: the socket server runs in this process and has to answer.
      const run = async (args: string[], stdin = ""): Promise<{ out: string; code: number }> => {
        const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "bin", "collie"), ...args], {
          stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe",
          env: { ...process.env, COLLIE_STATE_DIR: dir, HC_TERMINAL_ID: "t1" },
        });
        const out = (await new Response(child.stdout).text()).trim();
        await child.exited;
        return { out, code: child.exitCode ?? -1 };
      };
      expect((await run(["alert", "Deploy is down", "--body", "why"])).out).toBe("the service's words");
      expect(seen.at(-1)).toEqual({ url: "/alert", body: { title: "Deploy is down", body: "why" } });
      expect((await run(["alert", "Deploy is down", "--json"])).out).toBe(JSON.stringify({ text: "the service's words", ref: "FOLD-1" }));
      expect((await run(["tell-assistant", "vm-demo/t3", "hello there"])).out).toBe("the service's words");
      expect(seen.at(-1)).toEqual({ url: "/tell-assistant", body: { target: "vm-demo/t3", text: "hello there" } });
      // The hooks: their own words, not JSON.
      expect((await run(["_allow", "--command", "collie-task"], JSON.stringify({ tool_input: { command: "collie task status" } }))).out).toBe("ALLOWED");
      expect(seen.at(-1)!.body.raw).toContain("collie task status");
      expect((await run(["_session-note", "c1"])).out).toBe("_session-note words");
      // What the service doesn't answer is still the vendored command's, on `collie vendored`:
      // where there is no vendored layer to run, that half is not this test's to check.
      if (vendorPresent) {
        const vendored = await run(["vendored", "where"]);
        expect(vendored.code).toBe(0);
        expect(vendored.out).toContain(".json");
      }
      server.stop(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
