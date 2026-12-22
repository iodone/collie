// What a space's Assistant knows of the person's settings: the ones that shape how it makes and
// runs tasks, resolved for its space (Everywhere's, then this machine's from before, then the
// space's own), as a short "Your settings" block, like the Settings block a worker's brief ends
// with. Pure: the settings file, Autopilot's state and the clock are passed in.

import { createHash } from "node:crypto";
import { LABELS } from "./labels.ts";
import { bare, DEFAULTS, MAX_RUNNING } from "./settings.ts";
import { agentKey } from "./task-options.ts";
import { feedbackRepo, TURNED_OFF, TURNED_ON } from "./reactions.ts";

export type Json = Record<string, any>;

/** What an Assistant was last told, on its terminal: a short hash of each settings line. */
export const LABEL = LABELS.settings;

export const HEAD = ("Your settings: (Shepherdr settings for this space, the truth for every task you add; a task's own --set wins, "
  + "and `collie task show <id>` says what one task has)");
export const BY: Record<string, string> = { space: "set for this space", machine: "this machine's setting", everywhere: "your setting everywhere" };
export const NOTICE_END = "Nothing to answer: reply only <hc no-reply/>.";

/** (name, layer) of a settings file, least specific first: Everywhere's, this machine's (agent and
 *  task values set before machine scope went), the space's own. */
export function layers(d: Json, space: string | null | undefined): [string, Json][] {
  const obj = (value: unknown): Json => {
    const x = value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Json) } : {};
    // Reactions as they were kept under the old `assistant` section, where the layer has no agents'.
    const old = x.assistant && typeof x.assistant === "object" ? x.assistant : {};
    if (typeof old.reactions === "boolean") {
      x.agents = { reactions: old.reactions, ...(x.agents && typeof x.agents === "object" ? x.agents : {}) };
      // The legacy section held nothing but reactions: it is not a role's own settings block, and
      // that block is now named the same, so it must not reach what a role reads.
      if (Object.keys(old).every((key) => key === "reactions")) delete x.assistant;
    }
    return x;
  };
  const machines = d.machines && typeof d.machines === "object" ? d.machines : {};
  const machine = obj(machines[d.here || "local"]);
  const spaces = d.spaces && typeof d.spaces === "object" ? d.spaces : {};
  const own = space ? obj(spaces[bare(space)]) : {};
  return [["everywhere", obj(d.everywhere)], ["machine", machine], ["space", own]];
}

/** The values that apply, from the defaults and the layers (most specific wins). */
export function resolveSettings(ls: [string, Json][]): Json {
  const out: Json = Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, { ...value }]));
  for (const [, layer] of ls) {
    for (const [key, value] of Object.entries(layer)) {
      if (value && typeof value === "object" && !Array.isArray(value) && out[key] && typeof out[key] === "object") {
        for (const [k, v] of Object.entries(value as Json)) if (v !== null && v !== undefined) out[key][k] = v;
      } else if (key in out && value !== null && value !== undefined) {
        out[key] = value;
      }
    }
  }
  return out;
}

/** An agent pick {agent, model, effort} (or its argv) in a few words. */
export function pickWords(pick: unknown, unset: string): string {
  if (!pick || typeof pick !== "object") return unset;
  const p = pick as Json;
  if (!p.agent && !p.argv) return unset;
  const agent = p.agent ?? agentKey((p.argv as unknown[]).map(String));
  return agent + (p.model ? `, model ${p.model}` : "") + (p.effort ? `, effort ${p.effort}` : "");
}

export type Row = { key: string; label: string; text: string; value: string; by: string | null; scope: string };

/** The block's lines for a space. by: who set a line that differs from the default (null: the
 *  default); scope: "space" when the space sets one of its parts itself, else "everywhere" (or
 *  "machine"). auto: (on, schedule words, direction) of its Autopilot. */
export function rows(input: { space: string | null | undefined; d: Json; auto: [boolean, string, string] }): Row[] {
  const { space, d } = input;
  const ls = layers(d, space);
  const [on, every, direction] = input.auto;

  const lines = (cfg: Json, autopilot: [boolean, string, string]): [string, string, string, string, [string, string | null][]][] => {
    const t = cfg.tasks ?? {};
    const notes = (["start", "finish"] as const).filter((which) => String(t[`${which}_notes`] ?? "").trim());
    const [aOn, aEvery, aDir] = autopilot;
    const reacting = (cfg.agents ?? {}).reactions !== false;
    const offering = (cfg.agents ?? {}).feedback !== false;
    const repo = feedbackRepo(d);
    const pick = cfg.driver || cfg.worker;
    return [
      ["agent", "Task agent", pickWords(pick, "claude, its own default model and effort"),
        pickWords(pick, "claude").replace(", model ", "/").replace(", effort ", "/"),
        [["driver", null], ["worker", null]]],
      ["base", "Base branch", String(t.base ?? "").trim() ? `${t.base} (new tasks branch from it)` : "the folder's checked-out branch",
        String(t.base ?? "").trim(), [["tasks", "base"]]],
      ["worktrees", "Worktrees", t.worktrees !== false ? "on (in a git repo, a worktree and branch per task)" : "off (tasks work in the folder itself)",
        t.worktrees === false ? "off" : "on", [["tasks", "worktrees"]]],
      ["max_running", "Tasks at once", `${t.max_running || MAX_RUNNING} per folder (more wait and start by themselves)`,
        String(t.max_running || MAX_RUNNING), [["tasks", "max_running"]]],
      ["notes", "Task notes", notes.length > 0 ? `${notes.join(" and ")} notes set (every brief includes them)` : "none",
        notes.join(",") || "none", [["tasks", "start_notes"], ["tasks", "finish_notes"]]],
      ["autopilot", "Autopilot", aOn ? `on, ${aEvery}` + (aDir ? `, direction: ${aDir}` : "")
        : "off" + (aDir ? ` (direction when on: ${aDir})` : ""), aOn ? "on" : "off",
        [["autopilot", "every"], ["autopilot", "events"], ["autopilot", "direction"], ["autopilot", null]]],
      ["reactions", "Reactions", reacting ? "on (react to some of the person's messages with one emoji)"
        : "off (never react to the person's messages)", reacting ? "on" : "off", [["agents", "reactions"]]],
      ["feedback", "Feedback offers", offering ? `on (offer once to file a Shepherdr problem as an issue on ${repo}, only on the person's yes)`
        : "off (never offer feedback for Shepherdr; file nothing)", offering ? "on" : "off",
        [["agents", "feedback"], ["agents", "feedback_repo"]]],
    ];
  };

  const have = lines(resolveSettings(ls), [on, every, direction]);
  const fallback = Object.fromEntries(lines(resolveSettings([]), [false, every, ""]).map((row) => [row[0], row[2]]));
  const out: Row[] = [];
  for (const [key, label, text, value, parts] of have) {
    const sets = (layer: Json): boolean => {
      if (key === "autopilot" && layer === ls[2][1] && on) return true; // its switch is the space's own
      return parts.some(([section, field]) => (field === null ? Boolean(layer[section])
        : Boolean(layer[section]) && typeof layer[section] === "object" && layer[section][field] !== null && layer[section][field] !== undefined));
    };
    const setters = ls.filter(([, layer]) => sets(layer)).map(([name]) => name);
    const scope = setters.at(-1) ?? "everywhere";
    const by = setters.length > 0 && text !== fallback[key] ? setters.at(-1)! : null;
    out.push({ key, label, text, value, by, scope });
  }
  return out;
}

export const block = (rs: Row[]): string =>
  [HEAD, ...rs.map((row) => `- ${row.label}: ${row.text}` + (row.by ? `; ${BY[row.by]}` : ""))].join("\n");

/** The label's value: each line's key and a short hash of what it says. */
export const digest = (rs: Row[]): string =>
  rs.map((row) => `${row.key}:${createHash("sha1").update(row.text).digest("hex").slice(0, 6)}`).join(",");

export const parseLabel = (label: string | null | undefined): Record<string, string> | null =>
  label ? Object.fromEntries(label.split(",").filter((part) => part.includes(":")).map((part) => part.split(":", 2) as [string, string])) : null;

const attr = (value: unknown): string => String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** The message a running Assistant gets when some of its settings changed: one hidden
 *  <herdr-setting> line each, the last saying nothing needs an answer. */
export function notice(changed: Row[]): string {
  return changed.map((row, index) => {
    const words = row.key === "reactions"
      ? (row.value === "on" ? TURNED_ON : TURNED_OFF)
      : `${row.label} is now ${row.text}` + (row.by ? `; ${BY[row.by]}` : "; Herdr's default")
        + (["autopilot", "feedback"].includes(row.key) ? "." : ". Tasks you add from now on get it; running ones keep their brief.");
    const end = index === changed.length - 1 ? ` ${NOTICE_END}` : "";
    return `<herdr-setting name="${row.key}" value="${attr(row.value)}" scope="${row.scope}">${words}${end}</herdr-setting>`;
  }).join("\n");
}
