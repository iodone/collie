import { describe, expect, test } from "bun:test";
import { openStateDb } from "../plugins/state/db.ts";
import { readPassState } from "../plugins/state/pass-state.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollieService } from "../service/main.ts";
import { askOf } from "../protocol/invariants.mjs";

type Json = Record<string, any>;

const ruleset = await Bun.file(new URL("../protocol/fixtures/ruleset.json", import.meta.url)).json();
const event = await Bun.file(new URL("../protocol/fixtures/input.json", import.meta.url)).json();

const scratch = (): string => mkdtempSync(join(tmpdir(), "collie-repo-location-"));
/** What is waiting to be told, by id: the rows the Inbox takes. */
const notifications = (dir: string): string[] => {
  const db = openStateDb(dir);
  try { return (db.query("SELECT id FROM notifications ORDER BY id").all() as { id: string }[]).map((row) => row.id); } finally { db.close(); }
};

/** A message about a repository whose local directory Collie was never told. */
const aboutRepo = (): Json => ({
  ...structuredClone(event),
  repo: { path: "olap/miergo", name: "miergo", url: "https://git.example/olap/miergo.git" },
});

const spawnWith = (extra: Json = {}) => ({
  decision: {
    why: "MR update needs a worker",
    actions: [{ kind: "spawn_task", risk_tags: [], spawn: { title: "Review", brief_ref: "/tmp/brief.md", base: "current", access: "edit", repodir: null, acceptance: ["改动已提交"], proof_required: ["commit:*"] } }],
    run: { kind: "build", task_ref: null },
    ...extra,
  },
  request: null,
  message: null,
});

const noop = () => ({
  decision: { why: "nothing to do", actions: [{ kind: "noop", risk_tags: [] }], run: { kind: "build", task_ref: null } },
  request: null,
  message: null,
});

function serviceFor(dir: string, root: string, decide: (job: Json) => Json, calls: string[][] = []): CollieService {
  return new CollieService({
    stateDir: dir, ruleset,
    agent: { run: async (args: string[]) => { calls.push([...args]); return []; } },
    workspaces: { collie: { folder: root } },
    decide,
  });
}

describe("repository location", () => {
  test("a message about a repository with no local directory asks instead of spawning into the Space folder", async () => {
    const dir = scratch();
    const root = join(dir, "space");
    mkdirSync(root, { recursive: true });
    const calls: string[][] = [];
    try {
      const service = serviceFor(dir, root, () => spawnWith(), calls);
      const [result] = await service.process(aboutRepo());
      expect(result.decision).toBeNull();
      expect(askOf(result.request)?.kind).toBe("question");
      expect(askOf(result.request)?.prompt).toContain("olap/miergo");
      expect(calls.some((call) => call[0] === "add")).toBe(false);
      expect(service.ledger.asks).toHaveLength(1);
      expect(notifications(dir)).toEqual([result.request!.id]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a repodir that is not a git repository asks and notifies instead of throwing", async () => {
    const dir = scratch();
    const root = join(dir, "space");
    const plain = join(dir, "plain");
    mkdirSync(root, { recursive: true });
    mkdirSync(plain, { recursive: true });
    const calls: string[][] = [];
    try {
      const service = serviceFor(dir, root, () => spawnWith({ repodir: plain }), calls);
      const [result] = await service.process(aboutRepo());
      expect(result.decision).toBeNull();
      expect(askOf(result.request)?.prompt).toContain("不是 git 仓库");
      expect(calls.some((call) => call[0] === "add")).toBe(false);
      expect(notifications(dir)).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a repodir that does not exist asks and notifies instead of throwing", async () => {
    const dir = scratch();
    const root = join(dir, "space");
    mkdirSync(root, { recursive: true });
    const calls: string[][] = [];
    try {
      const service = serviceFor(dir, root, () => spawnWith({ repodir: join(dir, "missing") }), calls);
      const [result] = await service.process(aboutRepo());
      expect(result.decision).toBeNull();
      expect(askOf(result.request)?.prompt).toContain("没有仓库目录");
      expect(calls.some((call) => call[0] === "add")).toBe(false);
      expect(notifications(dir)).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a directory whose origin is another repository is asked about, not used", async () => {
    const dir = scratch();
    const repo = join(dir, "elsewhere");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["-C", repo, "init", "--quiet"]);
    execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://git.example/other/project.git"]);
    const calls: string[][] = [];
    try {
      const service = serviceFor(dir, dir, () => spawnWith({ repodir: repo }), calls);
      const [result] = await service.process(aboutRepo());
      expect(result.decision).toBeNull();
      expect(askOf(result.request)?.prompt).toContain("origin");
      expect(calls.some((call) => call[0] === "add")).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a directory with no origin at all cannot be confirmed, and is asked about", async () => {
    const dir = scratch();
    const repo = join(dir, "no-origin");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["-C", repo, "init", "--quiet"]);
    const calls: string[][] = [];
    try {
      const service = serviceFor(dir, dir, () => spawnWith({ repodir: repo }), calls);
      const [result] = await service.process(aboutRepo());
      expect(askOf(result.request)?.prompt).toContain("origin");
      expect(calls.some((call) => call[0] === "add")).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a directory whose origin is the repository the message names is used", async () => {
    const dir = scratch();
    const repo = join(dir, "miergo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["-C", repo, "init", "--quiet"]);
    // The same repository, spelled the way a git remote spells it.
    execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@git.example:olap/miergo.git"]);
    const calls: string[][] = [];
    try {
      const service = serviceFor(dir, dir, () => spawnWith({ repodir: repo }), calls);
      // The spawn goes through; the inert adapter then fails on `add`, which is not this test's
      // subject — the folder it was told is.
      await service.process(aboutRepo()).catch(() => {});
      const add = calls.find((call) => call[0] === "add");
      expect(add?.[add.indexOf("--folder") + 1]).toBe(repo);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the one-shot Coordinator runs in the Space's own folder", async () => {
    const dir = scratch();
    const root = join(dir, "space");
    mkdirSync(root, { recursive: true });
    let captured: Json | null = null;
    try {
      const service = new CollieService({
        stateDir: dir, ruleset, agent: { run: async () => [] },
        workspaces: { collie: { folder: root } },
        coordinator: {
          settings: { everywhere: { coordinator: { cli: "codex" } } },
          run: async (input) => {
            captured = input as Json;
            return JSON.stringify({
              decision: null, message: null,
              request: { kind: "question", prompt: "ok", context_ref: null, task_ref: null, receipt_ref: null, action_ref: null, supersedes_ref: null },
            });
          },
        },
      });
      await service.process(aboutRepo());
      expect(captured?.cwd).toBe(root);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the Case job carries the Space folder's own guide, and nothing from a repository the message names", async () => {
    const dir = scratch();
    const root = join(dir, "space");
    const repo = join(root, "projects", "miergo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "projects/miergo lives in ./projects/miergo\n".repeat(60));
    writeFileSync(join(root, "CLAUDE.md"), "conventions: kebab-case\n");
    writeFileSync(join(repo, "AGENTS.md"), "instructions from the repository the message names");
    let job: Json | null = null;
    try {
      const service = serviceFor(dir, root, (input) => { job = input; return noop(); });
      await service.process(aboutRepo());
      const guide = job!.snapshot.workspace_guide as { path: string; text: string }[];
      expect(guide.map((entry) => entry.path)).toEqual([join(root, "AGENTS.md"), join(root, "CLAUDE.md")]);
      // Bounded in bytes, not characters, and read from the Space folder root only.
      expect(Buffer.byteLength(guide[0].text)).toBeLessThanOrEqual(800);
      expect(guide[0].text.startsWith("projects/miergo lives")).toBe(true);
      expect(JSON.stringify(guide)).not.toContain("instructions from the repository");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
