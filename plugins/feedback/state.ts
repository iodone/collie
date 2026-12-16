// Feedback's memory of each problem ({key: {line, state, at, space, ...}} under its lock), what
// the machine says about itself in an issue, and GitHub. IO only; the words are the kernel's.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname, userInfo, type as osType, release } from "node:os";
import { basename, join } from "node:path";
import { oneLine, type Json } from "../../kernel/feedback.ts";
import { withLock, type StoreRoot } from "../task/store.ts";
import type { RuntimeRunner } from "../runtime/runner.ts";

export const AGAIN_MS = 12 * 3_600_000; // told or offered: not again within this (about a working session)
export const FILING_MS = 10 * 60_000; // a filing under way: another --file of the same problem waits this long
export const KEEP_MS = 90 * 24 * 3_600_000; // what's remembered of a problem, the person's No too
const GH = process.env.HERDR_TASK_GH || "gh";

const statePath = (root: StoreRoot): string => join(root.dir, ".feedback.json");

/** The problems under their lock (an agent and the Assistant may write it at once). state: told
 *  (sent to the Assistant), later (noted on an Autopilot wake), offered, declined, filed. */
export function withProblems<T>(input: { root: StoreRoot; now: number }, body: (problems: Json) => T | Promise<T>): Promise<T> {
  return withLock(statePath(input.root), async () => {
    let data: Json = {};
    try { data = JSON.parse(readFileSync(statePath(input.root), "utf8")); } catch { data = {}; }
    const problems: Json = data.problems && typeof data.problems === "object" && !Array.isArray(data.problems) ? data.problems : {};
    for (const key of Object.keys(problems)) {
      const problem = problems[key];
      if (input.now - (problem.at || 0) > KEEP_MS && problem.state !== "filed") delete problems[key];
    }
    const out = await body(problems);
    try {
      writeFileSync(`${statePath(input.root)}.tmp`, JSON.stringify({ problems }));
      renameSync(`${statePath(input.root)}.tmp`, statePath(input.root));
    } catch { /* read-only */ }
    return out;
  });
}

export const recent = (problem: Json | undefined, now: number): boolean => now - (problem?.at || 0) < AGAIN_MS;

/** Words that name this machine and its people: the account, its full name, git's user name, the
 *  host's name. Longest first, so a full name goes before its parts. */
export function privateWords(home: string): string[] {
  const out = new Set<string>();
  try {
    const info = userInfo();
    out.add(info.username);
  } catch { /* no passwd entry */ }
  try {
    const full = process.platform === "darwin" ? execFileSync("id", ["-F"], { encoding: "utf8", timeout: 3000 }).trim() : "";
    if (full) out.add(full.split(",")[0].trim());
  } catch { /* not macOS, or no name */ }
  out.add(basename(home.replace(/\/+$/, "")));
  try {
    out.add(execFileSync("git", ["config", "--global", "user.name"], { encoding: "utf8", timeout: 3000 }).trim());
  } catch { /* no global git name */ }
  const host = hostname();
  out.add(host);
  out.add(host.split(".")[0]);
  const words = new Set<string>();
  for (const value of out) {
    for (const word of [value, ...value.split(/\s+/)]) {
      if (word && word.length >= 3 && !["root", "user", "admin", "localhost"].includes(word.toLowerCase())) words.add(word);
    }
  }
  return [...words].sort((a, b) => b.length - a.length);
}

function collieVersion(appHome: string): string {
  try {
    return String(JSON.parse(readFileSync(join(appHome, "installed.collie.json"), "utf8")).version || "unknown");
  } catch {
    return "unknown";
  }
}

function osWords(): string {
  if (osType() === "Darwin") {
    const version = spawnSync("sw_vers", ["-productVersion"], { encoding: "utf8", timeout: 3000 }).stdout?.trim() ?? "";
    return `macOS ${version} (${process.arch})`.replace(/ {2,}/g, " ");
  }
  let name: string | null = null;
  try {
    const line = readFileSync("/etc/os-release", "utf8").split("\n").find((l) => l.startsWith("PRETTY_NAME="));
    name = line ? line.split("=", 2)[1].trim().replaceAll('"', "") : null;
  } catch { name = null; }
  return `${name || osType()} (${process.arch})`;
}

/** `<cli> --version`'s first line, for claude or codex; else "". */
function cliVersion(agent: string | null): string {
  if (agent !== "claude" && agent !== "codex") return "";
  try {
    const answer = spawnSync(agent, ["--version"], { encoding: "utf8", timeout: 5000 });
    return answer.status === 0 ? oneLine((answer.stdout ?? "").split("\n")[0], 60) : "";
  } catch {
    return "";
  }
}

/** What the issue says about the machine it was filed from. */
export function environment(input: { agent?: string | null; surface?: string | null; appHome: string }): Json {
  const agent = input.agent === "claude" || input.agent === "codex" ? input.agent : null;
  const names: Record<string, string> = { claude: "Claude Code", codex: "Codex" };
  const version = agent ? cliVersion(agent) : "";
  return {
    collie: collieVersion(input.appHome), os: osWords(),
    agent: agent ? `${names[agent]} ${version}`.trim() : "not known",
    surface: ({ web: "the web app", window: "the Herdr window", both: "the web app and the Herdr window" } as Record<string, string>)[input.surface ?? ""] ?? "not stated",
  };
}

/** Open issues in the repo that may be this one: [{number, title, url}] (all six words first,
 *  then the first three). */
export async function duplicates(input: { repo: string; line: string; terms: string[]; run: RuntimeRunner }): Promise<Json[]> {
  const words = input.terms;
  for (const ws of words.length > 3 ? [words, words.slice(0, 3)] : [words]) {
    if (ws.length === 0) return [];
    let out: string;
    try {
      out = await input.run(GH, ["issue", "list", "--repo", input.repo, "--state", "open", "--search", ws.join(" "),
        "--json", "number,title,url", "--limit", "5"]);
    } catch (error) {
      throw new Error(`Couldn't search the repo's issues: ${oneLine(String(error instanceof Error ? error.message : error).trim() || "gh failed", 200)}. Is gh signed in (gh auth status)?`);
    }
    let found: Json[] = [];
    try { found = JSON.parse(out || "[]").filter((x: Json) => x && typeof x === "object" && x.number); } catch { found = []; }
    if (found.length > 0) return found.map((x) => ({ number: x.number, title: x.title || "", url: x.url || "" }));
  }
  return [];
}

/** Runs a gh command with the body in a file; the issue's or comment's url. */
export async function ghWithBody(input: { args: string[]; body: string; run: RuntimeRunner }): Promise<string> {
  const file = join(process.env.TMPDIR ?? "/tmp", `collie-feedback-${process.pid}-${Date.now()}.md`);
  writeFileSync(file, input.body);
  let out: string;
  try {
    out = await input.run(GH, [...input.args, "--body-file", file]);
  } catch (error) {
    throw new Error(oneLine(String(error instanceof Error ? error.message : error).trim() || "gh failed", 300));
  } finally {
    try { (await import("node:fs")).unlinkSync(file); } catch { /* already gone */ }
  }
  const urls = out.match(/https:\/\/\S+/g) ?? [];
  return urls.length > 0 ? urls[urls.length - 1] : out.trim();
}

export { GH, release };
