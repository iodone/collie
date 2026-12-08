import { describe, expect, test } from "bun:test";
import { vendorPresent } from "./vendor.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendAlert } from "../plugins/herdr/alert.ts";
import { storePath, storeRoot } from "../plugins/task/store.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

// What an agent tells the person when something can't wait: this test runs the vendored command on
// fixed callers (test/vendor-alert.py) and compares the ported alert with it.
// The vendored command's answer for fixed inputs, where it can be run: without it these
// comparisons are skipped (npm run test:baseline runs them).
const vendor = vendorPresent ? JSON.parse(spawnSync("python3", [new URL("./vendor-alert.py", import.meta.url).pathname], {
  cwd: new URL("../", import.meta.url).pathname, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}).stdout) : {};
const NOW = vendor.now as number;

const sandbox = () => {
  const dir = mkdtempSync(join(tmpdir(), "collie-alert-"));
  mkdirSync(join(dir, "folder"), { recursive: true });
  mkdirSync(join(dir, "tasks"), { recursive: true });
  return { root: storeRoot(join(dir, "tasks")), folder: join(dir, "folder"), dir };
};

/** The label an alert writes, with the id and the clock fixed as the probe fixes them. */
const alertOf = async (input: { labels?: Record<string, string>; title: string; body?: string; task?: string; folder?: string; me?: string }) => {
  const { root, folder, dir } = sandbox();
  const sent: string[][] = [];
  try {
    const run: RuntimeRunner = async (_file, args) => {
      sent.push(args);
      if (args[0] === "get") return JSON.stringify({ address: args[1], state: "live", labels: input.labels ?? {} });
      return "";
    };
    const alert = await sendAlert({
      run, root, me: input.me ?? "t9", title: input.title, ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.task !== undefined ? { task: input.task } : {}), ...(input.folder !== undefined ? { folder: input.folder } : {}), now: NOW,
    });
    // The id is random: the probe fixes it, so the label is compared with the same one.
    const label = sent.at(-1)![2].split("=", 2)[1].replace(`"id":"${alert.id}"`, '"id":"abc123ef"');
    return { alert: { ...alert, id: "abc123ef" }, label, dir, folder, root, sent };
  } catch (error) {
    return { error: String(error instanceof Error ? error.message : error), dir, folder, root, sent };
  }
};

describe.skipIf(!vendorPresent)("an alert", () => {
  test("the label it writes and its refusals are the vendored command's", async () => {
    for (const [name, input] of Object.entries({
      plain: { title: "  Deploy   is down ", body: "Checks fail on main since 12:40" },
      no_body: { title: "Deploy is down" },
      task_label: { title: "Deploy is down", body: "why", labels: { "herdr.task": "work-collie#12" } },
      long: { title: "x".repeat(200), body: "y".repeat(400) },
      empty_title: { title: "   " },
      too_long: { title: "x".repeat(241) },
    })) {
      const got = await alertOf(input);
      if (got.error) {
        expect({ [name]: { error: got.error } }).toEqual({ [name]: vendor.alerts[name] });
        expect(got.sent.some((call) => call[0] === "label")).toBe(false);
      } else {
        expect({ [name]: { label: got.label, said: got.alert } }).toEqual({ [name]: vendor.alerts[name] });
        expect(got.sent.at(-1)!.slice(0, 2)).toEqual(["label", "t9"]);
      }
      rmSync(got.dir, { recursive: true, force: true });
    }
  });

  test("it names the caller's own task, or the one --task says, and says it is about that task", async () => {
    const { root, folder, dir } = sandbox();
    try {
      writeFileSync(storePath(root, folder).path, JSON.stringify({
        version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2,
        tasks: [{ id: 1, title: "Ship it", prompt: "", mode: "here", state: "running", created_at: 1, agents: [], depends_on: [] }],
      }));
      const sent: string[][] = [];
      const run: RuntimeRunner = async (_file, args) => {
        sent.push(args);
        if (args[0] === "get") return JSON.stringify({ address: "t9", state: "live", labels: { "herdr.task": `${storePath(root, folder).slug}#1` } });
        return "";
      };
      const own = await sendAlert({ run, root, me: "t9", title: "Deploy is down", now: NOW });
      expect(own).toMatchObject({ title: "Deploy is down", task: "FOLD-1" });
      expect(own.about).toBeUndefined();
      const about = await sendAlert({ run, root, me: "t9", title: "Deploy is down", task: "1", folder, now: NOW });
      expect(about).toMatchObject({ task: "FOLD-1", about: true });
      // No terminal to label: it says so rather than writing somewhere else.
      await expect(sendAlert({ run, root, me: "", title: "Deploy is down", now: NOW }))
        .rejects.toThrow("Run it from an agent's own terminal");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
