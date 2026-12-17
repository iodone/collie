// Feedback for Shepherdr: an agent that hits a problem in Shepherdr itself offers, once, to file
// it as a GitHub issue, and files it only with the person's yes. Pure: the words, the key, the
// redaction and the issue's shape; the state, GitHub and herdr are the plugins' work.

import { createHash } from "node:crypto";

export type Json = Record<string, any>;

export const LINE_MAX = 160;
export const FIELD_MAX = 1500; // a body section's length: never a log pasted whole
export const FIELD_LINES = 25;
export const FIELDS: [string, string][] = [
  ["goal", "Goal"], ["happened", "What happened"], ["tried", "What was tried"],
  ["expected", "Expected"], ["fix", "Suggested fix"], ["repro", "Steps to reproduce"],
];
const STOP = new Set(("a an and are as at be but by can could did do does doesnt dont for from had has have i in is isnt it its "
  + "me my no not of on or our so that the their them then there these this to too was wasnt we were what when "
  + "where which while who why will with wont would you your").split(" "));

/** One line of at most n characters, cut with an ellipsis. */
export function oneLine(text: unknown, n = LINE_MAX): string {
  const s = String(text ?? "").split(/\s+/).filter(Boolean).join(" ");
  return s.length <= n ? s : `${s.slice(0, n - 1).replace(/\s+$/, "")}…`;
}

/** The telling words of a line, in order. */
export const wordsOf = (line: unknown): string[] =>
  (String(line).toLowerCase().replaceAll("'", "").match(/[a-z0-9]+/g) ?? []).filter((word) => !STOP.has(word));

/** A problem's key: the words of its one line that say something, in order. */
export const keyOf = (line: unknown): string => createHash("sha1").update(wordsOf(line).join(" ")).digest("hex").slice(0, 10);

const SECRETS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, // a JWT
  // a long run of letters and digits mixed (a key, a token): 32 or more
  /(?<![\w/.-])(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{32,}={0,2}(?![\w/.-])/g,
];
const NAMED_SECRET = /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?)[A-Z0-9_]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi;
const BEARER = /\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi;
const URL_AUTH = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const HOME_PATH = /(?:\/home|\/Users)\/[^/\s'"`]+/g;
const TAILNET = /\b[\w-]+(?:\.[\w-]+)*\.ts\.net\b/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

/** Text fit for a public issue: secrets, tokens, credentials in URLs, e-mail addresses, home
 *  paths (made ~), tailnet names and IP addresses, and the names of this machine and its people
 *  gone. private: the words to hide. */
export function redact(text: unknown, privateWords: string[], home: string): string {
  let s = String(text ?? "");
  const own = home.replace(/\/+$/, "");
  s = (own ? s.replaceAll(`${own}/`, "~/") : s).replace(HOME_PATH, "~");
  for (const rx of SECRETS) s = s.replace(rx, "<redacted>");
  s = s.replace(NAMED_SECRET, (_m, name: string, sep: string) => `${name}${sep}<redacted>`);
  s = s.replace(BEARER, (_m, kind: string) => `${kind} <redacted>`);
  s = s.replace(URL_AUTH, "$1<redacted>@");
  s = s.replace(EMAIL, "<email>");
  s = s.replace(TAILNET, "<host>");
  s = s.replace(IPV4, "<ip>");
  for (const word of privateWords) {
    s = s.replace(new RegExp(`(?<![\\w-])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "gi"), "<name>");
  }
  return s;
}

/** A section's words, never a log whole: at most FIELD_LINES lines and FIELD_MAX characters. */
export function trim(text: unknown): string {
  let s = String(text ?? "").trim();
  const lines = s.split("\n");
  if (lines.length > FIELD_LINES) s = `${lines.slice(0, FIELD_LINES).join("\n")}\n… (cut)`;
  return s.length <= FIELD_MAX ? s : `${s.slice(0, FIELD_MAX).replace(/\s+$/, "")} … (cut)`;
}

/** The issue's body, redacted: each section (Not known when empty), then Environment. */
export function issueBody(input: { line: string; fields: Json; env: Json; privateWords: string[]; home: string }): string {
  const parts: string[] = [];
  for (const [key, head] of FIELDS) {
    const words = trim(input.fields[key]);
    parts.push(`## ${head}\n\n${words || "_Not known._"}`);
  }
  parts.push("## Environment\n\n" + [
    `- Collie: ${input.env.collie || "unknown"}`,
    `- Machine: ${input.env.os || "unknown"}`,
    `- Agent CLI: ${input.env.agent || "not known"}`,
    `- Used from: ${input.env.surface || "not stated"}`,
  ].join("\n"));
  parts.push("_Filed by a Collie agent with the person's yes (Settings › Agents › Feedback offers)._");
  return redact(parts.join("\n\n"), input.privateWords, input.home);
}

/** The words a duplicate search uses: the line's telling words once redacted (it leaves this
 *  machine too), at most six. */
export function searchTerms(line: string, privateWords: string[], home: string): string[] {
  const marks = new Set(["redacted", "name", "email", "host", "ip"]);
  return wordsOf(redact(line, privateWords, home)).filter((word) => word.length > 2 && !marks.has(word)).slice(0, 6);
}

const attr = (value: unknown): string =>
  String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The one news line an agent's report goes to its Coordinator as. */
export function newsLine(input: { ref: string; title: string | null; line: string; details: string | null; key: string }): string {
  const more = oneLine(input.details, 900);
  const text = `${input.ref} feedback: ${input.line}` + (more ? ` · ${more}` : "") + ` (${oneLine(input.title || "Shepherdr", 80)})`;
  return `<herdr-news task="${attr(input.ref)}" event="feedback" key="${input.key}">${text.replaceAll("<", "‹").replaceAll(">", "›")}</herdr-news>`;
}

/** What a Coordinator is told when it may offer a problem. */
export const offerWords = (line: string, key: string): string =>
  `Offer it once, when you're between things (never mid-work, never while the person is in the middle of `
  + `something urgent): ask with your question tool "Leave feedback for Shepherdr about ${line}?" with Yes, No and `
  + `Edit first. Yes: collie feedback send --key ${key} "${line}" --file --goal … --happened … --tried … `
  + `--expected … --fix … --repro … --surface web|window. Edit first: show the draft (add --dry-run), take their `
  + `changes, then file. No: collie feedback send --key ${key} "${line}" --no.`;
