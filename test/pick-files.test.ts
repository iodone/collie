// The chat's attach button asks the desktop's own file picker over D-Bus. The stub bus these tests
// run against (test/pick-files-bus.ts) marshals every message itself, so the client's lengths,
// alignment and signatures are checked by an implementation that is not its own.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stubBus, type Report, type StubMode } from "./pick-files-bus.ts";

const REPO = resolve(import.meta.dir, "..");
const CLIENT = join(REPO, "mods/collie-chat/pick-files");
const bases: string[] = [];

afterEach(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

async function pick(mode: StubMode, uris: string[] = [], title?: string) {
  const base = mkdtempSync(join(tmpdir(), "collie-pick-"));
  bases.push(base);
  const socket = join(base, "bus");
  const reportPath = join(base, "report.json");
  const bus = stubBus({ socket, report: reportPath, mode, uris });
  await bus.ready;
  const client = Bun.spawn([process.execPath, CLIENT, ...(title ? [title] : [])], {
    env: { ...process.env as Record<string, string>, DBUS_SESSION_BUS_ADDRESS: `unix:path=${socket}` },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(client.stdout).text(), new Response(client.stderr).text(), client.exited,
  ]);
  const report = await bus.done;
  expect(existsSync(reportPath)).toBe(true);
  return { out, err, code, report: JSON.parse(readFileSync(reportPath, "utf8")) as Report };
}

describe("the desktop file picker", () => {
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
    expect(report.open?.parent).toBe("");
    expect(report.open?.title).toBe("Attach files");
    expect(report.open?.options.handle_token[0]).toBe("s");
    expect(report.open?.options.multiple).toEqual(["b", true]);
    expect(report.open?.options.accept_label).toEqual(["s", "Attach"]);
  }, 20_000);

  test("a title reaches the portal", async () => {
    const { report } = await pick("files", ["file:///tmp/one"], "Pick attachments");
    expect(report.open?.title).toBe("Pick attachments");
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
