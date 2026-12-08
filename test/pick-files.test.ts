// The chat's attach button asks the desktop's own file picker over D-Bus. The stub bus these tests
// run against speaks the protocol through jeepney (pure Python), so the client's lengths, alignment
// and signatures are checked by an implementation that is not ours. Skipped where jeepney is absent;
// set COLLIE_JEEPNEY_PYTHON to a interpreter that has it.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canRun } from "./probe.ts";

const REPO = resolve(import.meta.dir, "..");
const CLIENT = join(REPO, "mods/collie-chat/pick-files");
const STUB = join(import.meta.dir, "pick-files-broker.py");

function pythonWithJeepney(): string | null {
  for (const candidate of [process.env.COLLIE_JEEPNEY_PYTHON, "python3"]) {
    if (!candidate) continue;
    if (canRun(candidate, ["-c", "import jeepney"])) return candidate;
  }
  return null;
}

const PYTHON = pythonWithJeepney();
const bases: string[] = [];

afterEach(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

async function pick(mode: string, uris: string[] = [], title?: string) {
  const base = mkdtempSync(join(tmpdir(), "collie-pick-"));
  bases.push(base);
  const socket = join(base, "bus");
  const reportPath = join(base, "report.json");
  const stub = Bun.spawn([PYTHON as string, STUB, socket, reportPath, mode, JSON.stringify(uris)], { stdout: "pipe", stderr: "pipe" });
  for (let attempt = 0; attempt < 300 && !existsSync(socket); attempt++) await Bun.sleep(10);
  const client = Bun.spawn([process.execPath, CLIENT, ...(title ? [title] : [])], {
    env: { ...process.env as Record<string, string>, DBUS_SESSION_BUS_ADDRESS: `unix:path=${socket}` },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(client.stdout).text(), new Response(client.stderr).text(), client.exited,
  ]);
  const stubCode = await stub.exited;
  const stubErr = await new Response(stub.stderr).text();
  expect({ stubCode, stubErr }).toEqual({ stubCode: 0, stubErr: "" });
  return { out, err, code, report: JSON.parse(readFileSync(reportPath, "utf8")) };
}

const describeIf = PYTHON ? describe : describe.skip;

describeIf("the desktop file picker", () => {
  test("the chosen files come back as paths", async () => {
    const { out, code, report } = await pick("files", [
      "file:///home/me/a.txt",
      "file:///home/me/b%20c.txt",
      "file:///home/me/%E4%B8%AD%E6%96%87.txt",
      "https://example.com/not-a-file",
    ]);
    expect(code).toBe(0);
    expect(out).toBe("/home/me/a.txt\n/home/me/b c.txt\n/home/me/中文.txt\n");
    // hello, then the subscription, then the call: the answer cannot arrive before the listener.
    expect(report.calls).toEqual(["Hello", "AddMatch", "OpenFile"]);
    expect(report.errors).toEqual([]);
    expect(report.rule).toContain(`path='${report.request_path}'`);
    expect(report.rule).toContain("member='Response'");
    expect(report.rule).toContain("interface='org.freedesktop.portal.Request'");
    expect(report.request_path).toMatch(/^\/org\/freedesktop\/portal\/desktop\/request\/1_42\/herdr_chat_\d+$/);
    expect(report.open.parent).toBe("");
    expect(report.open.title).toBe("Attach files");
    expect(report.open.options.handle_token[0]).toBe("s");
    expect(report.open.options.multiple).toEqual(["b", true]);
    expect(report.open.options.accept_label).toEqual(["s", "Attach"]);
  }, 20_000);

  test("a title reaches the portal", async () => {
    const { report } = await pick("files", ["file:///tmp/one"], "Pick attachments");
    expect(report.open.title).toBe("Pick attachments");
  }, 20_000);

  test("cancelling prints nothing", async () => {
    const { out, code } = await pick("cancel");
    expect(code).toBe(0);
    expect(out).toBe("");
  }, 20_000);

  test("a portal that refuses is reported, not hung on", async () => {
    const { code, err, out } = await pick("error");
    expect(code).not.toBe(0);
    expect(out).toBe("");
    expect(err).toContain("org.freedesktop.portal.Error.Failed");
    expect(err).toContain("no portal here");
  }, 20_000);
});
