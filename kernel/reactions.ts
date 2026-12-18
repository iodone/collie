// Reactions (Settings › Agents › Reactions, on unless turned off) and Feedback offers: what an
// agent is taught at the start of each session, and what it is told when the setting changes.
// Pure: the words and the settings lookups; the terminal labels are the plugins' work.

import { LABELS } from "./labels.ts";
import { bare, DEFAULTS } from "./settings.ts";

export type Json = Record<string, any>;

/** What an agent was last taught, on its terminal: "on" or "off". */
export const LABEL = LABELS.reactions;

export const GUIDE = ("Reactions (on in Settings): react to some of the person's messages with one emoji, as a person would in a chat: "
  + "pick the most specific, delightful or funny emoji that fits that message, not a generic 👍 or 👀 by default: "
  + "🚀 for a launch, 🔥 for a great result, 🐛 for a bug report, 🧹 for a cleanup ask, 🫡 for a direct order, 🤌 for a nice detail, "
  + "🍿 for drama, 😂 at a joke, 🙏 for thanks, ✅ on their ask once it's done; 👀 or 👍 only when nothing more fitting does. "
  + "Keep it tasteful: most messages get none; never more than one per message; never instead of an answer they need. "
  + "Write it on a line of its own in the reply that ends your turn: <hc react=\"👀\" to=\"first words of their message\"/>. In to=, leave out double quotes or make them curly (“ ”). "
  + "A message that needs no words back (a thanks, an ok, a joke) gets only the reaction: that line, then <hc no-reply/>, nothing else.");
export const TURNED_ON = `Reactions are now on in Settings. ${GUIDE.slice(GUIDE.indexOf(": ") + 2)}`;
export const OFF = "Reactions are off in Settings: never react to the person's messages (no <hc react> lines).";
export const TURNED_OFF = "Reactions are now off in Settings: don't react to the person's messages any more (no <hc react> lines).";
// A notice to an agent that may be at work (a worker mid-task): it carries on.
export const CARRY_ON = "Nothing to answer: carry on with what you were doing; if nothing, reply only <hc no-reply/>.";

export const AGENT_NOTE = ("Feedback for Shepherdr (on in Settings): when Shepherdr itself misbehaves, not the project's own code (a Shepherdr, "
  + "task service, web app or window feature that doesn't work as meant, a Herdr command failing like a bug, the person "
  + "frustrated with Shepherdr), run collie feedback send \"<one line>\" --details \"<goal, what was tried, what went wrong, "
  + "expected, suggested fix>\" once per problem and carry on: it returns at once and the space's Coordinator asks the "
  + "person whether to file it. Never file an issue yourself; no secrets, private paths or whole logs.");

/** Settings › Agents › Reactions in a space, for every agent there: the space's own, else
 *  Everywhere's, else on. A layer's agents.reactions, else what was kept as coordinator.reactions
 *  (when only the Coordinator reacted): the window and the web app move it. */
export function reactionsOn(space: string | null | undefined, d: Json): boolean {
  const own = space ? (d.spaces ?? {})[bare(space)] : null;
  for (const layer of [own, d.everywhere]) {
    for (const key of ["agents", "assistant"]) {
      const agents = layer && typeof layer === "object" ? (layer as Json)[key] : null;
      const value = agents && typeof agents === "object" ? (agents as Json).reactions : null;
      if (typeof value === "boolean") return value;
    }
  }
  return DEFAULTS.agents.reactions;
}

/** "space" when the space sets Reactions itself, else "everywhere". */
export function scopeOf(space: string | null | undefined, d: Json): "space" | "everywhere" {
  const own = space ? (d.spaces ?? {})[bare(space)] : null;
  const sets = Boolean(own) && typeof own === "object" && ["agents", "assistant"].some((section) => {
    const part = (own as Json)[section];
    return part && typeof part === "object" && typeof part.reactions === "boolean";
  });
  return sets ? "space" : "everywhere";
}

/** The message a running agent gets when Reactions change for its space: a hidden
 *  <herdr-setting> line, needing no answer: one at work carries on. */
export function told(on: boolean, scope = "everywhere"): string {
  const words = on ? TURNED_ON : TURNED_OFF;
  return `<herdr-setting name="reactions" value="${on ? "on" : "off"}" scope="${scope}">${words} ${CARRY_ON}</herdr-setting>`;
}

/** Settings › Agents › Feedback offers in a space: its own, else Everywhere's, else on. */
export function feedbackOn(space: string | null | undefined, d: Json): boolean {
  const own = space ? (d.spaces ?? {})[bare(space)] : null;
  for (const layer of [own, d.everywhere]) {
    const agents = layer && typeof layer === "object" ? (layer as Json).agents : null;
    if (agents && typeof agents === "object" && typeof agents.feedback === "boolean") return agents.feedback;
  }
  return DEFAULTS.agents.feedback;
}

/** owner/name from a repo setting ("owner/name", a github.com URL), else null. */
export function repoOf(value: unknown): string | null {
  let v = String(value ?? "").trim();
  v = v.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//, "").replace(/\/+$/, "").replace(/\.git$/, "");
  return /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(v) ? v : null;
}

/** The repo feedback is filed to: Everywhere's agents.feedback_repo, else upstream's. */
export function feedbackRepo(d: Json): string {
  const everywhere = d.everywhere && typeof d.everywhere === "object" ? d.everywhere : {};
  const agents = everywhere.agents && typeof everywhere.agents === "object" ? everywhere.agents : {};
  return repoOf(agents.feedback_repo) ?? DEFAULTS.agents.feedback_repo;
}
