// `collie feedback`: an agent that isn't a Coordinator reports a problem in Shepherdr and its
// Coordinator gets one news line (held while the person writes to it); a Coordinator is told
// whether to offer it, and files it — a duplicate search first, then the issue — only on yes.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIELDS, issueBody, keyOf, newsLine, offerWords, oneLine, redact, searchTerms, trim, type Json } from "../../kernel/feedback.ts";
import { feedbackOn, feedbackRepo, repoOf } from "../../kernel/reactions.ts";
import { bare } from "../../kernel/settings.ts";
import { agentKey } from "../../kernel/task-options.ts";
import { LABELS } from "../../kernel/labels.ts";
import { hold } from "../../plugins/agent/news.ts";
import { spaceOf } from "../../plugins/agent/reactions.ts";
import { coordinatorIn, isCoordinator } from "../../plugins/herdr/launch.ts";
import { duplicates, environment, FILING_MS, ghWithBody, GH, privateWords, recent, withProblems } from "../../plugins/feedback/state.ts";
import { storePath, type StoreRoot } from "../../plugins/task/store.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";

export type FeedbackOptions = {
  root: StoreRoot; cfg: Json; now: number; run: RuntimeRunner; home: string; appHome: string; me?: string | null;
};

const VALUE_FLAGS = new Set(["--details", "--key", "--title", "--repo", "--comment", "--surface", "--goal", "--happened", "--tried", "--expected", "--fix", "--repro"]);
const BOOLEAN_FLAGS = new Set(["--file", "--no", "--later", "--list", "--new", "--dry-run", "--json"]);

/** The command line as flags and its own words. */
export function parseArgs(args: string[]): { flags: Record<string, string | true>; words: string[] } {
  const flags: Record<string, string | true> = {};
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) { words.push(arg); continue; }
    if (VALUE_FLAGS.has(arg)) flags[arg.slice(2)] = args[++i] ?? "";
    else if (BOOLEAN_FLAGS.has(arg)) flags[arg.slice(2)] = true;
    else flags[arg.slice(2)] = true;
  }
  return { flags, words };
}

/** The caller's own terminal and its labels. */
async function me(input: FeedbackOptions): Promise<{ address: string | null; terminal: Json }> {
  const address = input.me !== undefined ? input.me : process.env.HC_TERMINAL_ID ?? null;
  const terminal = address ? JSON.parse(await input.run("hc", ["get", address, "--json"]).catch(() => "null") || "null") ?? {} : {};
  return { address, terminal };
}

/** The CLI an agent runs (claude, codex), from its label or its program, else null. */
function agentOf(terminal: Json): string | null {
  const labels = terminal.labels ?? {};
  const argv = terminal.foreground?.argv ?? terminal.argv ?? [];
  return labels[LABELS.agent] ?? (argv.length > 0 ? agentKey(argv.map(String)) : null);
}

/** The caller's task as people name it, from its herdr.task label, else null. */
function taskRef(root: StoreRoot, labels: Json): [string, string | null] | null {
  const value = String(labels[LABELS.task] ?? "");
  const at = value.lastIndexOf("#");
  if (at < 1 || !value.slice(at + 1)) return null;
  const slug = value.slice(0, at);
  const n = value.slice(at + 1);
  try {
    const data = JSON.parse(readFileSync(join(root.dir, `${slug}.json`), "utf8"));
    const task = (data.tasks ?? []).find((t: Json) => String(t.id) === n);
    return [data.prefix ? `${data.prefix}-${n}` : `#${n}`, task?.title ?? null];
  } catch {
    return null;
  }
}

const callerSpace = (labels: Json): string | null => labels[LABELS.space] ?? labels[LABELS.coordinatorSpace] ?? labels[LABELS.taskSpace] ?? null;

/** `collie feedback "<one line>" --details "…"`: what the command answers, and its words. */
export async function feedbackCommand(input: FeedbackOptions & { args: string[] }): Promise<{ view: Json; text: string }> {
  const { flags, words } = parseArgs(input.args);
  const line = oneLine(words.join(" "));
  const { address, terminal } = await me(input);
  const labels = terminal.labels ?? {};
  const assistant = Boolean(terminal.state) && isCoordinator(terminal);
  const space = callerSpace(labels) ?? spaceOf(terminal, input.cfg);
  const say = (view: Json, text: string) => ({ view, text });

  if (flags.list) {
    return withProblems(input, (problems) => {
      const rows = Object.entries(problems)
        .filter(([, p]) => ["told", "later"].includes(p.state) && (!space || !p.space || bare(p.space) === bare(space)))
        .map(([key, p]) => ({ key, ...p }));
      return say({ problems: rows }, rows.map((r) => `${r.key}  ${r.state}  ${r.line}`).join("\n") || "Nothing waits to be offered.");
    });
  }
  if (!line && !flags.key) {
    throw new Error('Say the problem in one line: collie feedback "Ready refused my proof" --details "…"');
  }
  if ((flags.file || flags.no || flags.later) && !assistant) {
    throw new Error("Only a Coordinator asks the person and files feedback: run collie feedback \"<one line>\" --details \"…\" "
      + "and your Coordinator offers it. Carry on with your work.");
  }
  const key = String(flags.key ?? "") || keyOf(line);
  const on = feedbackOn(space, input.cfg);

  const decision = await withProblems(input, async (problems) => {
    const problem = problems[key] as Json | undefined;
    const said = line || problem?.line || "";
    if (flags.no) {
      problems[key] = { ...(problem ?? {}), line: said, state: "declined", at: input.now, space };
      return say({ key, state: "declined" }, "Remembered: the person said no. Never offer this one again.");
    }
    if (!on && !flags["dry-run"]) {
      return say({ key, sent: false, why: "off" },
        flags.file ? "Feedback offers are off in Settings: nothing filed."
          : "Feedback offers are off in Settings: nothing sent, nothing to offer. Carry on.");
    }
    if (!flags.file) return offerOrTell({ ...input, problems, key, problem, line: said, terminal, address, labels, assistant, space, flags });
    const known = { ...(problem ?? {}) };
    if (known.state === "filed" && !flags["dry-run"]) {
      return say({ key, filed: true, url: known.url }, `Already filed: ${known.url}. Nothing filed again.`);
    }
    if (known.state === "filing" && input.now - (known.at || 0) < FILING_MS && !flags["dry-run"]) {
      return say({ key, filed: false, why: "filing" }, "It's being filed right now: nothing filed again.");
    }
    if (!flags["dry-run"]) problems[key] = { ...known, line: said, state: "filing", at: input.now };
    return { file: { known, line: said } } as { file: { known: Json; line: string } };
  });
  if (!("file" in decision)) return decision;

  // Filing talks to GitHub: outside the lock, so an agent's report never waits on it. Marked
  // "filing" meanwhile, so a second --file of the same problem can't file it twice.
  const { known, line: filed } = decision.file;
  try {
    return await fileIt({ ...input, flags, key, problem: known, line: filed, agent: agentOf(terminal) });
  } finally {
    if (!flags["dry-run"]) {
      await withProblems(input, (problems) => {
        if (problems[key]?.state === "filing") { // not filed (duplicates found, or gh failed): as it was
          if (Object.keys(known).length > 0) problems[key] = known;
          else delete problems[key];
        }
      });
    }
  }
}

/** Not filing, under the problems' lock: an Assistant is told whether to offer; any other agent's
 *  report goes to its Assistant as news, once per problem. */
async function offerOrTell(input: FeedbackOptions & {
  problems: Json; key: string; problem: Json | undefined; line: string; terminal: Json; address: string | null;
  labels: Json; assistant: boolean; space: string | null; flags: Record<string, string | true>;
}): Promise<{ view: Json; text: string }> {
  const { problems, key, problem: p, line, flags } = input;
  const state = p?.state;
  const say = (view: Json, text: string) => ({ view, text });
  if (state === "filing" && input.now - (p?.at || 0) < FILING_MS) {
    return say({ key, sent: false, why: "filing" }, "Your Coordinator is filing this one right now: nothing to do. Carry on.");
  }
  if (state === "declined") return say({ key, sent: false, why: "declined" }, "The person said no to this before: nothing to do. Carry on.");
  if (state === "filed") return say({ key, sent: false, why: "filed", url: p?.url }, `Already filed: ${p?.url}. Nothing to do. Carry on.`);
  const agent = agentOf(input.terminal);
  const entry: Json = {
    ...(p ?? {}), line, at: input.now, space: input.space,
    ...(flags.details ? { details: trim(flags.details) } : {}),
    ...(agent && !input.assistant ? { agent } : {}),
  };
  if (input.assistant) {
    if (state === "offered" && recent(p, input.now)) return say({ key, offer: false, why: "offered" }, "Already offered: don't offer it again.");
    if (flags.later) {
      problems[key] = { ...entry, state: "later" };
      return say({ key, state: "later" }, "Noted: offer it once the person is back (collie feedback --list).");
    }
    problems[key] = { ...entry, state: "offered" };
    return say({ key, offer: true }, offerWords(line, key));
  }
  if (["told", "offered", "later"].includes(state ?? "") && recent(p, input.now)) {
    return say({ key, sent: false, why: "told" }, "Your Coordinator already has this one: nothing sent. Carry on.");
  }
  const to = await coordinatorIn(input.run, input.space);
  if (!to) {
    return say({ key, sent: false, why: "no-assistant" },
      "No Coordinator runs here to offer it: nothing sent. Say it in one line in your final message. Carry on.");
  }
  const [ref, title] = taskRef(input.root, input.labels) ?? [input.terminal.name ?? input.address ?? "Agent", null];
  const text = newsLine({ ref, title, line, details: typeof flags.details === "string" ? flags.details : null, key });
  // Held for the Assistant (sent by the next news pass): the lock may be busy for seconds while a
  // send goes out, and a report never waits on it.
  void hold(join(input.root.dir, ".held.json"), to, text, "news", input.now).catch(() => null);
  problems[key] = { ...entry, state: "told", by: ref };
  return say({ key, sent: true, to }, "Sent to your Coordinator: it asks the person whether to file it. Carry on with your work.");
}

/** The person said yes: a duplicate search first, then the issue (or a comment on one). Runs
 *  outside the problems' lock (gh may be slow); notes it as filed after. */
async function fileIt(input: FeedbackOptions & {
  flags: Record<string, string | true>; key: string; problem: Json; line: string; agent: string | null;
}): Promise<{ view: Json; text: string }> {
  const { flags, key } = input;
  const repo = repoOf(flags.repo) ?? feedbackRepo(input.cfg);
  const p = input.problem ?? {};
  const fields: Json = {};
  for (const [name] of FIELDS) fields[name] = typeof flags[name] === "string" ? flags[name] : null;
  if (!fields.happened && p.details) fields.happened = p.details;
  const env = environment({ agent: p.agent ?? input.agent, surface: typeof flags.surface === "string" ? flags.surface : null, appHome: input.appHome });
  const words = privateWords(input.home);
  const title = redact(oneLine(flags.title ?? input.line, 120), words, input.home);
  const body = issueBody({ line: input.line, fields, env, privateWords: words, home: input.home });
  const dups = flags.new ? [] : flags.comment ? [] : await duplicates({ repo, line: input.line, terms: searchTerms(input.line, words, input.home), run: input.run });
  if (flags["dry-run"]) {
    return {
      view: { repo, title, body, duplicates: dups },
      text: `Draft for ${repo} (nothing filed):\n\nTitle: ${title}\n\n${body}`
        + (dups.length > 0 ? `\n\nPossible duplicates: ${dups.map((x) => `#${x.number} ${x.title}`).join("; ")}` : ""),
    };
  }
  if (dups.length > 0) {
    return {
      view: { key, filed: false, duplicates: dups },
      text: "Possible duplicates are open:\n" + dups.map((x) => `- #${x.number} ${x.title} ${x.url}`).join("\n")
        + "\nAsk the person: add a comment there instead (--comment <number>), or file a new one anyway (--new).",
    };
  }
  const url = flags.comment
    ? await ghWithBody({ args: ["issue", "comment", String(flags.comment), "--repo", repo], body, run: input.run })
    : await ghWithBody({ args: ["issue", "create", "--repo", repo, "--title", title], body, run: input.run });
  await withProblems(input, (problems) => {
    problems[key] = { ...(problems[key] ?? p), line: input.line, state: "filed", at: input.now, url };
  });
  return {
    view: { key, filed: true, url },
    text: `${flags.comment ? "Commented" : "Filed"}: ${url} — tell the person this link in one line.`,
  };
}

export { storePath };
