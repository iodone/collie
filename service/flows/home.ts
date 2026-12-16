// Home: each machine's home space (the space at its home folder) has an Assistant that also
// looks after the machine — its disk, load and memory, processes stuck busy, and worktrees
// finished tasks left behind. Herdr tells it in tagged lines only what changed; the main
// machine's home Assistant also keeps every machine's overview. The main machine's round reads
// each home machine once a minute, judges, and sends.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVERY_MS, healthLines, KEEP_MS, metersWords, tagged, type Json } from "../../kernel/home.ts";
import { statusWord } from "../../kernel/task-status.ts";
import { LABELS } from "../../kernel/labels.ts";
import { newsRead, newsSend } from "../../plugins/agent/news.ts";
import type { ScreenReader } from "../../plugins/agent/screen.ts";
import { homeOn, localReport, mainHere, remoteReport } from "../../plugins/home/report.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import type { StoreRoot } from "../../plugins/task/store.ts";

export type HomeOptions = {
  root: StoreRoot; cfg: Json; now: number; run: RuntimeRunner; home: string; appHome: string; worktrees: string;
  report?: Json; screen?: ScreenReader;
};

const statePath = (root: StoreRoot): string => join(root.dir, ".home.json");

/** Sends one message of lines to an Assistant; false when it can't take it now. idleOnly: not
 *  while it works (the overview alone never steers a turn about something else). */
export async function deliver(input: HomeOptions & { to: string; lines: string[]; quiet?: Json; idleOnly?: boolean }): Promise<boolean> {
  const terminal = JSON.parse(await input.run("hc", ["get", input.to, "--json"]).catch(() => "null") || "null") ?? {};
  if (terminal.state !== "live" || (input.idleOnly && statusWord(terminal) === "working")) return false;
  if (!(await newsSend({
    run: input.run, address: input.to, text: input.lines.join("\n"), now: input.now, home: input.home,
    ...(input.screen ? { screen: input.screen } : {}),
  }))) return false;
  const read = terminal.labels?.[LABELS.chatRead];
  if (input.quiet && !input.to.includes("/") && String(read) === String(terminal.turn) && !(input.to in input.quiet)) {
    input.quiet[input.to] = { turn: terminal.turn, at: input.now };
  }
  return true;
}

/** The main machine's round, at most every EVERY_MS: each home machine's health news to its own
 *  home Assistant; every machine's task news and each home machine's health news, one line each,
 *  to the main machine's home Assistant. only: just this machine; to: send everything here. */
export async function homePass(input: HomeOptions & { force?: boolean; only?: string | null; to?: string | null }): Promise<void> {
  const report = input.report ?? {};
  if (!mainHere(input.appHome) && !input.to) return;
  let state: Json = {};
  try { state = JSON.parse(readFileSync(statePath(input.root), "utf8")); } catch { state = {}; }
  if (!input.force && input.now - (state.at ?? 0) < EVERY_MS) return;
  state.at = input.now;
  let spaces: Json[] = [];
  try {
    const listed = await input.run("herdr-app", ["ls"]).catch(() => "");
    spaces = JSON.parse(listed || "{}").spaces ?? [];
  } catch { spaces = []; }
  const connected = JSON.parse(await input.run("hc", ["machine", "ls", "--json"]).catch(() => "{}") || "{}").machines ?? [];
  let names: (string | null)[] = [null, ...connected.filter((m: Json) => m.state === "connected").map((m: Json) => m.name)];
  const key = (m: string | null): string => m ?? "local";
  if (input.only) names = names.filter((m) => key(m) === input.only);
  const mainOn = homeOn(input.cfg, "local");
  const machines = (state.machines ??= {}) as Json;
  const reports: Record<string, Json> = {};
  const errors: Record<string, string> = {};

  await Promise.all(names.map(async (m) => {
    const k = key(m);
    const on = homeOn(input.cfg, k);
    if (!on && !mainOn) return;
    const mine: [string, string | null][] = spaces.filter((s) => (s.machine ?? null) === m).map((s) => [String(s.id).split("/").at(-1), s.folder ?? null]);
    const st = (machines[k] ??= {}) as Json;
    let since = mainOn ? (st.news_at ?? null) : null;
    if (mainOn && since === null) {
      since = input.now; // the first look: old news isn't news
      st.news_at = since;
    }
    try {
      reports[k] = m === null
        ? await localReport({ root: input.root, home: input.home, worktrees: input.worktrees, now: input.now, run: input.run, candidates: mine, since, newsOnly: !on })
        : await remoteReport({ machine: m, candidates: mine, since, newsOnly: !on, run: input.run });
    } catch (error) { // one machine never stops the rest
      errors[k] = String(error instanceof Error ? error.message : error).slice(0, 200);
    }
  }));

  const outbox = (state.outbox ??= []) as Json[];
  const mainRep = reports.local ?? {};
  const mainTo = input.to ?? mainRep.assistant ?? null;
  for (const m of names) {
    const k = key(m);
    const rep = reports[k];
    if (!rep) continue;
    const st = machines[k] as Json;
    if (rep.news?.length) st.news_at = Math.max(...rep.news.map((x: Json) => x.at ?? 0));
    if (!homeOn(input.cfg, k) || !("health" in rep)) continue;
    st.space = rep.space ?? null;
    st.assistant = rep.assistant ? (m ? `${m}/${rep.assistant}` : rep.assistant) : null;
    for (const [line, words] of healthLines(m, rep, st, input.now)) {
      outbox.push({ to: `home:${k}`, line, at: input.now });
      if (m && mainOn) {
        outbox.push({ to: "home:local", line: tagged("herdr-overview", `Machine ${m}: ${words}`, { machine: m, event: "health" }), at: input.now });
      }
    }
  }
  if (mainOn) {
    const namesById = new Map(spaces.map((s) => [s.id, s.name]));
    for (const m of names) {
      for (const x of (reports[key(m)]?.news ?? []) as Json[]) {
        const toThere = m && x.to ? `${m}/${x.to}` : x.to;
        if (toThere && toThere === mainTo) continue; // its own space's news: it had them
        const sid = m ? `${m}/${x.space}` : x.space;
        const space = namesById.get(sid) ?? x.folder ?? "?";
        const place = m ? `${m} · ${space}` : space;
        for (const line of x.lines ?? []) {
          const mt = /^<herdr-news task="([^"]*)" event="([^"]*)">(.*)<\/herdr-news>$/.exec(line);
          const [task, event, raw] = mt ? [mt[1], mt[2], mt[3]] : [null, null, String(line).replace(/<[^>]+>/g, "")];
          const text = String(raw).split(" · For AGENTS.md:")[0]; // the space's own Assistant decides that
          outbox.push({ to: "home:local", line: tagged("herdr-overview", `${place}: ${text}`, { machine: m ?? "", space, task, event }), at: input.now });
        }
      }
    }
  }
  // Each line waits for its home's Assistant (as seen this round): one that isn't live yet, or
  // whose machine didn't answer, gets it on a later round.
  const homes: Record<string, string | null> = {};
  for (const k of Object.keys(reports)) if (k in machines) homes[`home:${k}`] = input.to ?? machines[k].assistant ?? null;
  homes["home:local"] = mainTo;
  const quiet = (state.quiet ??= {}) as Json;
  const sent = (report.home ??= []) as Json[];
  const kept = outbox.filter((x) => input.now - x.at < KEEP_MS);
  outbox.length = 0;
  outbox.push(...kept);
  const by = new Map<string, Json[]>();
  for (const x of outbox) {
    const dest = homes[x.to];
    if (dest) by.set(dest, [...(by.get(dest) ?? []), x]);
  }
  for (const [dest, batch] of by) {
    const idleOnly = batch.every((x) => String(x.line).startsWith("<herdr-overview"));
    if (await deliver({ ...input, to: dest, lines: batch.map((x) => x.line), quiet, idleOnly })) {
      const gone = new Set(batch);
      const rest = outbox.filter((x) => !gone.has(x));
      outbox.length = 0;
      outbox.push(...rest);
      sent.push({ to: dest, lines: batch.map((x) => x.line) });
    }
  }
  // A machine that can't answer is said once per new reason.
  for (const k of Object.keys(reports)) delete machines[k]?.error;
  const told: Record<string, string> = {};
  for (const [k, e] of Object.entries(errors)) {
    if (machines[k]?.error !== e) told[k] = e;
    machines[k] = { ...(machines[k] ?? {}), error: e };
  }
  if (Object.keys(told).length > 0) report.home_errors = told;
  if (Object.keys(quiet).length > 0) await newsRead({ quiet, run: input.run, home: input.home, now: input.now });
  try {
    writeFileSync(`${statePath(input.root)}.tmp`, JSON.stringify(state));
    renameSync(`${statePath(input.root)}.tmp`, statePath(input.root));
  } catch { /* read-only */ }
}

/** `home show` (default): is this Assistant its machine's home one, the main machine's, and the
 *  machine now. `home report`: the facts, for the main machine's round. `home pass`: one round now. */
export async function homeCommand(input: HomeOptions & { args: string[] }): Promise<{ view: Json; text: string }> {
  const [what = "show", ...rest] = input.args;
  const flag = (name: string): string | undefined => {
    const at = rest.indexOf(`--${name}`);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  if (what === "report") {
    let candidates: [string, string | null][] = [];
    const spaces = flag("spaces");
    if (spaces) {
      try { candidates = JSON.parse(spaces); } catch { throw new Error("--spaces takes JSON: [[space id, folder], ...]"); }
    }
    const since = flag("since");
    const view = await localReport({
      root: input.root, home: input.home, worktrees: input.worktrees, now: input.now, run: input.run,
      candidates, since: since === undefined ? null : Number(since), newsOnly: rest.includes("--news-only"),
    });
    return { view, text: "" };
  }
  if (what === "pass") {
    const report: Json = {};
    await homePass({ ...input, report, force: true, only: flag("only") ?? null, to: flag("to") ?? null });
    const lines = (report.home ?? []).map((x: Json) => `to ${x.to}:\n  ${x.lines.join("\n  ")}`).join("\n");
    return {
      view: report,
      text: lines || (report.home_errors ? `Errors: ${JSON.stringify(report.home_errors)}` : "Nothing new to tell."),
    };
  }
  const here = input.cfg.here || "local";
  const me = process.env.HC_TERMINAL_ID
    ? JSON.parse(await input.run("hc", ["get", process.env.HC_TERMINAL_ID, "--json"]).catch(() => "null") || "null")
    : null;
  const cwd = me?.cwd ?? process.cwd();
  const home = homeOn(input.cfg, here) && cwd === input.home;
  const rep = await localReport({ root: input.root, home: input.home, worktrees: input.worktrees, now: input.now, run: input.run });
  const view: Json = {
    home, main: home && mainHere(input.appHome), machine: here === "local" ? null : here, on: homeOn(input.cfg, here),
    health: rep.health, top: rep.top, stuck: rep.stuck, worktrees: rep.worktrees,
  };
  const role = view.main ? "the main machine's home Assistant: this machine, plus every machine's overview"
    : home ? "this machine's home Assistant" : `not a home Assistant${view.on ? "" : " (Home Assistant is off for this machine in Settings)"}`;
  const text = [
    `You are ${role}.`,
    `Now: ${metersWords(rep.health)}`,
    ...Object.entries(rep.top as Record<string, string[]>).filter(([, v]) => v.length > 0).map(([k, v]) => `Most ${k}: ${v.join(", ")}`),
    `Stuck processes: ${rep.stuck.length}` + rep.stuck.map((p: Json) => `\n  ${p.name} (pid ${p.pid}) ${p.hours} h at ${Math.round(p.share * 100)}%: ${p.args}`).join(""),
    `Leftover worktrees: ${rep.worktrees.length}` + rep.worktrees.map((w: Json) => `\n  ${w.path} (${w.task || "no task"}${w.dirty ? ", uncommitted changes" : ""})`).join(""),
  ].join("\n");
  return { view, text };
}
