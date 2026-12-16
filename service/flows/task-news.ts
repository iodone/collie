// News: what changed in a space's tasks, told to its Assistant.
//
// Herdr itself tells a space's Assistant (its coordinator) when one of its tasks needs the person
// (with the reason), is Ready, is Done, failed, or went quiet: one tagged line each, and the lines
// of one moment as one message. Workers don't report. The status is the one people see. Each
// task's last told status is kept in .news.json, so a change is told once, also across restarts.
// A line goes only if its task still says so when it's sent: a status that flickers tells nothing.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LABELS } from "../../kernel/labels.ts";
import { backupNews, newsEvent, newsLine, NEWS_KEEP_MS, NEWS_SETTLE_MS, stallOf } from "../../kernel/news.ts";
import { STATUSES } from "../../kernel/task.ts";
import { bare } from "../../kernel/settings.ts";
import { viewTask } from "../../kernel/task.ts";
import { settingsPass } from "../../plugins/agent/assistant-settings.ts";
import { activity, heldPass, logNews, newsRead, newsSend } from "../../plugins/agent/news.ts";
import { reactionsPass } from "../../plugins/agent/reactions.ts";
import type { ScreenReader } from "../../plugins/agent/screen.ts";
import { coordinatorIn } from "../../plugins/herdr/launch.ts";
import type { RuntimeRunner } from "../../plugins/runtime/runner.ts";
import { locate, openStore, readList, storeFiles, type Json, type StoreRoot } from "../../plugins/task/store.ts";
import { liveProjection } from "./task-list.ts";

export type NewsOptions = {
  root: StoreRoot; now: number; run: RuntimeRunner; home: string; report?: Json;
  /** The person's settings file, as read; the settings and reactions passes work from it. */
  settings: Json;
  /** Only this folder's list, as the vendored pass's --folder. */
  folder?: string;
  /** How a terminal's screen is read; the default watches it with `hc attach --observe`. */
  screen?: ScreenReader;
};

/** What news would say of this task now: {view, event, stall}. */
async function newsState(input: {
  root: StoreRoot; store: Json; task: Json; now: number; run: RuntimeRunner; home: string;
}): Promise<{ view: Json; event: string | null; stall: [string, string] | null; running: Json[] }> {
  const { store, task, now, run, home } = input;
  if (task.state !== "running" && task.state !== "ready") {
    const view = { status: task.state in STATUSES ? task.state : "todo", needs: null, why: null };
    return { view, event: newsEvent(view), stall: null, running: [] };
  }
  const live = await liveProjection({ task, key: store.key(task), run, now, store, home });
  const view = viewTask({
    identity: { key: store.key(task), prefix: store.prefix, ref: store.ref(task), folder: store.loc.folder },
    task, running: live.running, helpers: live.helpers, read: live.read, known: true, now,
    onChange: () => { store.dirty = true; },
  });
  const stall = view.status === "working" ? stallOf({ task, view, last: activity(task, live.running, now), now }) : null;
  return { view, event: newsEvent(view), stall, running: live.running };
}

/** Notes each task's status; queues a line for each change worth telling, and sends the lines
 *  that settled, one message per Assistant. */
export async function newsPass(options: NewsOptions): Promise<Json> {
  const report = options.report ?? {};
  const { root, now, run, home } = options;
  const newsPath = join(root.dir, ".news.json");
  let state: Json = {};
  try { state = JSON.parse(readFileSync(newsPath, "utf8")); } catch { state = {}; }
  const seen = (state.seen ??= {}) as Json;
  const outbox = (state.outbox ??= []) as Json[];
  const quiet = (state.quiet ??= {}) as Json;
  // key -> (status, stall mark), to check queued lines against
  const current: Record<string, Json> = {};

  for (const path of storeFiles(root)) {
    const data = readList(path);
    if (!data || !Array.isArray(data.tasks) || !data.folder || !existsSync(data.folder)) continue;
    if (options.folder && locate(root, data.folder).folder !== locate(root, options.folder).folder) continue;
    const active = data.tasks.some((task: Json) => task.state === "running" || task.state === "ready");
    const store = openStore(root, locate(root, data.folder), active);
    let committed = false;
    try {
      const mine = (seen[store.slug] ??= {}) as Json;
      // The first look at a list only notes how its tasks are: old news isn't news.
      const first = !("_init" in mine);
      mine._init = true;
      for (const task of store.data.tasks) {
        const key = `${store.slug}#${task.id}`;
        const { view, event: told, stall, running } = await newsState({ root, store, task, now, run, home });
        // The Tasks panel reads the store, not the log: why its agent waits (its own status line,
        // its question, its last words), as `list` says it, it shows from here.
        const waits = view.needs === "reply" || view.needs === "asks" ? view.why : null;
        if (store.write && task.waits !== waits) {
          if (waits) task.waits = waits;
          else delete task.waits;
          store.dirty = true;
        }
        // Quiet on its own background work: Working in the Tasks panel too.
        if (store.write && Boolean(task.own_work) !== Boolean(view.own_work)) {
          if (view.own_work) task.own_work = true;
          else delete task.own_work;
          store.dirty = true;
        }
        const cur = { status: view.status, why: view.why ?? null, stall: stall ? stall[0] : null };
        current[key] = cur;
        const prev = mine[String(task.id)] as Json | undefined;
        mine[String(task.id)] = {
          status: cur.status, stall: cur.stall ?? prev?.stall ?? null,
          ...(view.needs ? { needs: view.needs } : {}),
        };
        // Its backup took over: told once; on a first look, old news.
        const backup = task.backup ?? {};
        const tellBackup = store.write && backup.state === "started" && !backup.told;
        if (tellBackup) {
          backup.told = true;
          task.backup = backup;
          store.dirty = true;
        }
        if (first || task.archived || !task.space) continue;
        const lines: [string, string][] = tellBackup ? [["backup", newsLine({ ref: store.ref(task), task, view, event: "backup", words: backupNews(task) })]] : [];
        // Taken back to work after it said ready, or its agent took up what needed the person:
        // told as it happens.
        let event = told;
        if (view.status === "working" && (prev?.status === "ready" || (prev?.needs === "attention" && task.attention))) {
          event = "working-again";
        }
        if (event && prev?.status !== view.status) lines.push([event, newsLine({ ref: store.ref(task), task, view, event })]);
        if (stall && stall[0] !== (prev?.stall ?? null)) lines.push(["stalled", newsLine({ ref: store.ref(task), task, view, event: "stalled", words: stall[1] })]);
        for (const [ev, text] of lines) {
          // A newer word on the same task replaces one not sent yet. A backup's line stands apart:
          // it neither replaces nor is replaced.
          const kept = outbox.filter((item) => !(
            item.key === key && ev !== "backup" && item.event !== "backup" && (item.event === ev || ev !== "stalled")
          ));
          outbox.length = 0;
          outbox.push(...kept);
          outbox.push({
            key, space: bare(task.space), folder: store.loc.folder.split("/").filter(Boolean).at(-1) ?? "",
            event: ev, status: view.status, stall: ev === "stalled" && stall ? stall[0] : null, text, at: now,
          });
        }
      }
      const ids = new Set(store.data.tasks.map((task: Json) => String(task.id)));
      for (const id of Object.keys(mine)) if (id !== "_init" && !ids.has(id)) delete mine[id];
      committed = store.dirty;
    } finally {
      store.close(committed);
    }
  }

  report.news ??= [];
  // Still true? A line whose task moved on since (or was removed) goes unsaid.
  const holds = (item: Json): boolean => {
    const cur = current[item.key];
    if ((options.folder && cur === undefined) || item.event === "backup") return true; // another folder's task: not looked at this time; a backup's line is news either way
    return Boolean(cur) && (item.event === "stalled" ? cur.stall === item.stall : cur.status === item.status);
  };
  const kept = outbox.filter((item) => holds(item) && now - item.at < NEWS_KEEP_MS);
  outbox.length = 0;
  outbox.push(...kept);
  for (const space of [...new Set(outbox.map((item) => item.space))]) {
    const batch = outbox.filter((item) => item.space === space);
    if (now - Math.min(...batch.map((item) => item.at)) < NEWS_SETTLE_MS) continue;
    const to = await coordinatorIn(run, space);
    const terminal = to ? JSON.parse(await run("hc", ["get", to, "--json"]).catch(() => "null") || "null") : null;
    if (to && await newsSend({
      run, address: to, text: batch.map((item) => item.text).join("\n"), now, home,
      ...(options.screen ? { screen: options.screen } : {}),
    })) {
      const sent = new Set(batch);
      const rest = outbox.filter((item) => !sent.has(item));
      outbox.length = 0;
      outbox.push(...rest);
      report.news.push({ to, lines: batch.map((item) => item.text) });
      // Kept for the main machine's home Assistant, which keeps every machine's overview.
      try {
        logNews(join(root.dir, ".newslog.json"), [{
          at: now, space, folder: batch[0].folder, to, lines: batch.map((item) => item.text),
        }]);
      } catch { /* never stops the news */ }
      // Read before the news: a <no-reply> to it leaves it read.
      const read = terminal?.labels?.[LABELS.chatRead] ?? null;
      if (terminal && String(read) === String(terminal.turn) && !(to in quiet)) {
        quiet[to] = { turn: terminal.turn, at: now };
      }
    }
  }
  // Settings changed for a space: its running Assistant told once, in one message. Reactions
  // changed for a space: every other running agent its hook taught told once.
  const screen = options.screen ? { screen: options.screen } : {};
  try {
    await settingsPass({ report, quiet, now, run, home, root, d: options.settings, ...screen });
  } catch (error) { // never stops the news
    report.settings_error = String(error instanceof Error ? error.message : error);
  }
  try {
    await reactionsPass({ report, quiet, now, run, home, root, d: options.settings, ...screen });
  } catch (error) { // never stops the news
    report.reactions_error = String(error instanceof Error ? error.message : error);
  }
  await newsRead({ quiet, run, home, now });
  await heldPass({ path: join(root.dir, ".held.json"), run, home, now, report, ...(options.screen ? { screen: options.screen } : {}) });
  try {
    writeFileSync(`${newsPath}.tmp`, JSON.stringify(state));
    renameSync(`${newsPath}.tmp`, newsPath);
  } catch { /* read-only */ }
  return report;
}
