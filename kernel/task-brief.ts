// The words a task's agent starts with: its brief, and the handoff a taking-over agent gets.
// Pure: the role's instructions, the settings and the browser's command are passed in.

import { bare, settingsFor, settingsLayers } from "./settings.ts";
import { shellQuote } from "./launch-argv.ts";
import { LINE_MAX, SUMMARY_MAX } from "./task-status.ts";
import { taskSettings, type Json } from "./task-options.ts";

export const SETTINGS_HEAD = "Settings: (from the task configuration; where the brief above says otherwise, it wins)";
export const SET_BY: Record<string, string> = {
  task: "set by the assistant for this task", folder: "this folder's setting",
  machine: "this machine's setting", all: "your setting everywhere",
};

type Layered = { settings: Json; folder: string; space?: string };

/** "Before you start: ..." on one line, or the head over the notes when they have several. */
export function notesPart(head: string, text: string): string {
  if (text.includes("\n")) return `${head}:\n${text}`;
  return text ? `${head}: ${text}` : "";
}

/** A task's "When a task starts" / "finishes" notes: its own, else its folder's from Settings. */
export function notes(input: Layered & { task: Json; which: "start" | "finish" }): string {
  const own = String(input.task[`${input.which}_notes`] ?? "").trim();
  if (own) return own;
  const layers = { settings: input.settings, folder: input.folder, space: input.space || input.task.space };
  const tasks = settingsTasks(layers);
  return String(tasks[`${input.which}_notes`] ?? "").trim();
}

/** The task settings of a folder's layer, as Settings holds them. */
function settingsTasks(input: Layered): Json {
  return settingsFor(settingsLayers(input)).tasks ?? {};
}

/** Where a worktree task works, and what its branch merges into. */
export function whereLine(task: Json): string {
  if (!task.worktree) return "";
  const base = task.base ? `, from ${task.base}, which it merges into` : "";
  return `You work in ${task.worktree} on branch ${task.branch}${base}.`;
}

/** Whether Settings offers feedback in a space: its own, else Everywhere's, else on. */
export function feedbackOn(settings: Json, space?: string | null): boolean {
  const own = space ? (settings.spaces ?? {})[bare(space)] : null;
  for (const layer of [own, settings.everywhere]) {
    const agents = layer && typeof layer === "object" ? (layer as Json).agents : null;
    if (agents && typeof agents === "object" && typeof (agents as Json).feedback === "boolean") return (agents as Json).feedback;
  }
  return true;
}

/** How the worker reports and finishes. */
export function closingLine(input: {
  ref: string; folder: string; task: Json; argv?: string[]; feedback: boolean; browserLine: string;
}): string {
  const { ref, folder, argv } = input;
  // The command names the Task. The folder is named only when the agent is not standing in it: a
  // worktree task works beside its list, and every other one is already in the folder it means.
  const where = input.task.mode === "worktree" ? ` --folder ${shellQuote(folder)}` : "";
  const done = input.task.mode === "worktree" ? "finished and committed" : "finished";
  let text = `When the work is ${done}, run \`collie task ready ${ref} --json${where} `
    + `--summary "<what the person now sees or can do, plain words, at most ${SUMMARY_MAX} characters>" `
    + `--details "<a few short bullets: what changed and how it was checked>" --proof <proof artifact id>; `
    + `all three are required. Optionally add \`--agents-md "<one line>"\` when you learned something `
    + `about setting up or testing this repo that its AGENTS.md lacks. The person accepts it from there; never mark it done yourself.`;
  text += ` At the start and at each natural step, say how it's going: \`collie task status ${ref} --json${where} `
    + `"<what you're doing now, at most ${LINE_MAX} characters>" --done <% of the whole task> --left <your best guess of how long is left, like 20m>\`: `
    + `always give \`--left\`, from your very first status on, and update it at every step; a rough guess beats none.`;
  text += ` Only for what truly can't wait, \`collie alert "<what, a few words>" --body "<why>"\` reaches the person at once `
    + `(a toast and a sound); a question waits in your chat instead.`;
  if (input.feedback) {
    text += ` A problem in Shepherdr itself, not this task's code: \`collie feedback "<one line>" --details "<goal, what was `
      + `tried, what went wrong, expected, suggested fix>"\` returns at once and your Coordinator offers the person to file `
      + `it; carry on.`;
  }
  text += " Use the public `collie` CLI for task, alert, feedback and secret operations.";
  text += input.browserLine;
  text += ` Secrets (keys, tokens, passwords) are used by name, never seen: \`collie secret ask NAME --why "…"\` `
    + `(then end your turn), \`collie secret run NAME -- <command>\`, \`collie secret list\`; these run without asking too.`;
  if (argv && argv[0].split("/").at(-1) === "codex") {
    text += ` Codex's sandbox can't reach Herdr, so give those commands sandbox_permissions "require_escalated" from the first try.`;
  }
  // No "report to your coordinator": Herdr tells the Assistant itself.
  return text;
}

/** The settings a brief ends with: what the task runs on, and where each setting comes from. */
export function settingsBlock(input: Layered & { task: Json; argv?: string[] }): string {
  const rows = taskSettings(input).map((row) =>
    `- ${row.label}: ${row.text}` + (row.by ? ` (${SET_BY[row.by]})` : ""));
  return [SETTINGS_HEAD, ...rows].join("\n");
}

/** What a task's own agent starts with. */
export function brief(input: Layered & {
  ref: string; task: Json; argv?: string[]; instructions: string; browserLine: string;
}): string {
  const { task } = input;
  let start = notesPart("Before you start", notes({ ...input, which: "start" }));
  if (start && task.worktree) start += `\n(The main folder is ${input.folder}.)`;
  const body = `Your task, ${input.ref}:\n${(String(task.prompt ?? "").trim() || task.title)}`;
  const finish = notesPart("Before you say ready", notes({ ...input, which: "finish" }));
  const parts = [
    input.instructions, start, body, whereLine(task), finish,
    closingLine({ ref: input.ref, folder: input.folder, task, argv: input.argv, feedback: feedbackOn(input.settings, task.space), browserLine: input.browserLine }),
    settingsBlock(input),
  ];
  return parts.filter((part) => part).join("\n\n");
}

/** What an agent taking over from another one starts with. */
export function handoff(input: Layered & {
  ref: string; task: Json; prev?: Json | null; argv?: string[]; instructions: string; browserLine: string;
}): string {
  const { task, prev } = input;
  const lines = [
    `You are taking over task ${input.ref} "${task.title}" from another agent.`,
    input.instructions,
    whereLine(task),
    `The task:\n${(String(task.prompt ?? "").trim() || task.title)}`,
  ];
  if (prev?.log) {
    lines.push(`The previous agent (${prev.agent || "agent"}) kept its session log at ${prev.log}: read the recent part to pick up where it left off.`);
  } else if (prev) {
    lines.push(`The previous agent (${prev.agent || "agent"}) left no session log; check the folder's state (git status, git log) before you continue.`);
  }
  lines.push(notesPart("Before you continue, if it isn't done yet", notes({ ...input, which: "start" })));
  lines.push(notesPart("Before you say ready", notes({ ...input, which: "finish" })));
  lines.push(closingLine({
    ref: input.ref, folder: input.folder, task, argv: input.argv,
    feedback: feedbackOn(input.settings, task.space), browserLine: input.browserLine,
  }));
  lines.push(settingsBlock({ ...input, space: undefined }));
  return lines.filter((line) => line).join("\n\n");
}
