import { describe, expect, test } from "bun:test";
import { readPassState, writePassState } from "../plugins/state/pass-state.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueBody, keyOf, newsLine, offerWords, oneLine, redact, searchTerms, trim, wordsOf } from "../kernel/feedback.ts";
import { storePath, storeRoot, type Json } from "../plugins/task/store.ts";
import { scratchRoot, seedList } from "./support/store.ts";
import { feedbackCommand } from "../service/flows/feedback.ts";
import type { RuntimeRunner } from "../plugins/runtime/runner.ts";

// Feedback for Shepherdr: the kernel is compared with the answers recorded for fixed
// words (test/goldens/feedback.json, captured once), then the command's paths are driven.
// The answers for these fixed inputs, captured once in test/goldens/.
const recorded = JSON.parse(readFileSync(new URL("./goldens/feedback.json", import.meta.url), "utf8"));
const NOW = 1_700_000_000_000;
const HOME = "/home/me";
const PRIVATE = ["Ada Lovelace", "Ada", "laptop"];
const LINE = "Ready  refused my proof again";
const TEXT = "Key ghp_abcdefghijklmnopqrstuvwxyz012345 and API_KEY=hunter2\n"
  + "bearer abcdefghijklmnop1234 and https://*******@example.com/x\n"
  + "mail me at ada@example.com from /home/me/dev/app on laptop.tail.ts.net 10.0.0.7\n"
  + "Ada Lovelace and Ada ran it on laptop; a long token " + "a1".repeat(20) + ".";
const FIELDS: Json = { goal: "Prove the thing", happened: "It refused", tried: "", expected: "It accepts", fix: "Look at the check", repro: "collie task ready\n".repeat(30) };
const ENV: Json = { collie: "1.2.3", os: "macOS 15.0 (arm64)", agent: "Claude Code 2.0", surface: "the Herdr window" };

describe("feedback's words", () => {
  test("its one line, key, trimming and redaction are the recorded ones", () => {
    expect(Object.fromEntries(["  a   b  ", "", "x".repeat(200), "y".repeat(40)].map((text) => [text, oneLine(text)]))).toEqual(recorded.one_line);
    expect({ "60": oneLine("z".repeat(100), 60) }).toEqual(recorded.one_line_n);
    expect({ line: wordsOf(LINE), stop: wordsOf("the a of it") }).toEqual(recorded.words_of);
    expect({ line: keyOf(LINE), other: keyOf("Ready refused my proof again!") }).toEqual(recorded.key_of);
    expect({
      short: trim("  hi  "), none: trim(null),
      long: trim(Array.from({ length: 30 }, (_, n) => `line ${n}`).join("\n")),
      wide: trim("w".repeat(2000)),
    }).toEqual(recorded.trim);
    expect({ text: redact(TEXT, PRIVATE, HOME), plain: redact("nothing to hide", PRIVATE, HOME) }).toEqual(recorded.redact);
    expect({ line: searchTerms(LINE, PRIVATE, HOME), redacted: searchTerms("Ada on laptop", PRIVATE, HOME) }).toEqual(recorded.search_terms);
  });

  test("the news line, the offer's words and the issue's body are the recorded ones", () => {
    expect({
      full: newsLine({ ref: "FOLD-1", title: "Ship it", line: LINE, details: "what happened", key: "abc123" }),
      bare: newsLine({ ref: "t1", title: null, line: LINE, details: null, key: "abc123" }),
    }).toEqual(recorded.news_line);
    expect(offerWords(LINE, "abc123")).toBe(recorded.offer_words);
    expect(issueBody({ line: LINE, fields: FIELDS, env: ENV, privateWords: PRIVATE, home: HOME })).toBe(recorded.issue_body);
  });
});

describe("the feedback command", () => {
  const sandbox = () => {
    const dir = mkdtempSync(join(tmpdir(), "collie-feedback-"));
    mkdirSync(join(dir, "folder"), { recursive: true });
    mkdirSync(join(dir, "tasks"), { recursive: true });
    return { root: scratchRoot(dir), folder: join(dir, "folder"), dir };
  };
  const worker = (slug: string) => ({ address: "t1", state: "live", name: "hat-1", foreground: { name: "claude", argv: ["claude"] }, labels: { "herdr.task": `${slug}#1`, "herdr.task.space": "alpha" } });
  const coordinator = { address: "c1", state: "live", template: "coordinator", foreground: { name: "claude" }, labels: { "herdr.space": "alpha", "herdr.role": "coordinator" } };

  test("an agent's report goes to its Coordinator as news, once per problem", async () => {
    const { root, folder, dir } = sandbox();
    try {
      seedList(root, folder, {
        version: 1, folder, kind: "folder", name: "folder", prefix: "FOLD", next: 2,
        tasks: [{ id: 1, title: "Ship it", prompt: "", mode: "here", state: "running", created_at: 1, agents: [], depends_on: [] }],
      })
      const mine = worker(storePath(root, folder).slug);
      const run: RuntimeRunner = async (_file, args) => {
        if (args[0] === "get") return JSON.stringify(args[1] === "c1" ? coordinator : args[1] === "t1" ? mine : { state: "dead" });
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.role=coordinator") ? [coordinator] : [] });
        return "{}";
      };
      const options = { root, cfg: {}, now: NOW, run, home: dir, appHome: join(dir, "app"), me: "t1" };
      const first = await feedbackCommand({ ...options, args: [LINE, "--details", "goal: prove it; what happened: it refused"] });
      expect(first.view).toMatchObject({ sent: true, to: "c1" });
      expect(first.text).toBe("Sent to your Coordinator: it asks the person whether to file it. Carry on with your work.");
      // Held for the Coordinator, as the news pass's held messages (sent by its next pass).
      await Bun.sleep(50);
      const held = readPassState(root.db, "held");
      expect(held.c1).toHaveLength(1);
      expect(held.c1[0]).toMatchObject({ how: "news", at: NOW });
      expect(held.c1[0].text).toContain('<herdr-news task="FOLD-1" event="feedback"');
      expect(held.c1[0].text).toContain("FOLD-1 feedback: Ready refused my proof again");
      // The same problem again: nothing sent.
      const again = await feedbackCommand({ ...options, args: [LINE, "--details", "x"] });
      expect(again.view).toMatchObject({ sent: false, why: "told" });
      // What waits to be offered.
      const list = await feedbackCommand({ ...options, args: ["--list"] });
      expect(list.view.problems).toHaveLength(1);
      expect(list.text).toContain("told");
      // Only a Coordinator files; offers off in Settings: nothing sent.
      await expect(feedbackCommand({ ...options, args: [LINE, "--file"] })).rejects.toThrow("Only a Coordinator asks the person");
      const off = await feedbackCommand({ ...options, cfg: { everywhere: { agents: { feedback: false } } }, args: ["Another problem"] });
      expect(off.view).toMatchObject({ sent: false, why: "off" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a Coordinator is told to offer it once, the person can say no, and on yes it files after a duplicate search", async () => {
    const { root, dir } = sandbox();
    try {
      const calls: string[][] = [];
      let dupes: Json[] = [{ number: 7, title: "Ready refuses proofs", url: "https://github.com/o/r/issues/7" }];
      const run: RuntimeRunner = async (file, args) => {
        if (file === "gh") {
          calls.push(args);
          if (args[1] === "list") return JSON.stringify(dupes);
          return "https://github.com/o/r/issues/8\n";
        }
        if (args[0] === "get") return JSON.stringify(args[1] === "c1" ? coordinator : { state: "dead" });
        if (args[0] === "ls") return JSON.stringify({ terminals: args.includes("herdr.role=coordinator") ? [coordinator] : [] });
        return "{}";
      };
      const options = { root, cfg: { everywhere: { agents: { feedback_repo: "o/r" } } }, now: NOW, run, home: dir, appHome: join(dir, "app"), me: "c1" };
      const offer = await feedbackCommand({ ...options, args: [LINE] });
      expect(offer.view).toMatchObject({ offer: true });
      expect(offer.text).toContain("Leave feedback for Shepherdr about");
      const twice = await feedbackCommand({ ...options, args: [LINE] });
      expect(twice.view).toMatchObject({ offer: false, why: "offered" });
      // A draft shows what would be filed, and finds the duplicate.
      const draft = await feedbackCommand({ ...options, args: [LINE, "--file", "--dry-run", "--happened", "It refused"] });
      expect(draft.view).toMatchObject({ repo: "o/r", duplicates: dupes });
      expect(String(draft.view.body)).toContain("## What happened\n\nIt refused");
      // On yes with a duplicate open: it asks the person rather than filing.
      const asked = await feedbackCommand({ ...options, args: [LINE, "--file"] });
      expect(asked.view).toMatchObject({ filed: false, duplicates: dupes });
      // No duplicate: it files, and says so once.
      dupes = [];
      const filed = await feedbackCommand({ ...options, args: [LINE, "--file", "--new"] });
      expect(filed.view).toMatchObject({ filed: true, url: "https://github.com/o/r/issues/8" });
      expect(calls.at(-1)!.slice(0, 3)).toEqual(["issue", "create", "--repo"]);
      const again = await feedbackCommand({ ...options, args: [LINE, "--file"] });
      expect(again.view).toMatchObject({ filed: true });
      expect(again.text).toContain("Already filed");
      // The person's no is remembered.
      const no = await feedbackCommand({ ...options, args: ["Another problem", "--no"] });
      expect(no.view).toMatchObject({ state: "declined" });
      const declined = await feedbackCommand({ ...options, args: ["Another problem"] });
      expect(declined.view).toMatchObject({ sent: false, why: "declined" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
