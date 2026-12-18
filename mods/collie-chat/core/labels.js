// The herdr labels Collie writes and reads — the mod side's copy of kernel/labels.ts.
// collie-sync copies this file into every mod listed in lib/COPIES, because a mod can only import
// files in its own folder. test/labels.test.ts fails when the two schemas name different labels.

/** @type {const} */
export const LABELS = {
  /** The task a terminal belongs to: "<list slug>#<id>". */
  task: "herdr.task",
  /** The Space the task runs in. */
  taskSpace: "herdr.task.space",
  /** What the terminal is: a task's driver, one of its helpers, a coordinator. */
  role: "herdr.role",
  /** The CLI an agent terminal runs. */
  agent: "herdr.agent",
  /** The tab an agent terminal is shown in. */
  tab: "herdr.tab",
  /** The Space a terminal belongs to. */
  space: "herdr.space",
  /** The Coordinator tab a task's agents report to. */
  coordinator: "herdr.coordinator",
  coordinatorTab: "herdr.coordinator.tab",
  coordinatorSpace: "herdr.coordinator.space",
  /** The chat pane an agent is parked behind, and what that pane remembers. */
  chat: "herdr.chat",
  chatOrigin: "herdr.chat.origin",
  chatSlot: "herdr.chat.slot",
  chatRead: "herdr.chat.read",
  /** How an agent terminal is resumed, and that a resume is pending. */
  resume: "herdr.resume",
  recovery: "herdr.recovery",
  /** What an Coordinator was last told of the person's settings (a short hash per line), and what
   *  any agent was last taught of Reactions ("on" or "off"). */
  settings: "herdr.settings",
  reactions: "herdr.reactions",
  /** Herdr's own bookkeeping on a terminal. */
  pinned: "herdr.pinned",
  seen: "herdr.seen",
  typing: "herdr.typing",
  /** A toast and a sound for something that cannot wait. */
  alert: "herdr.alert",
  /** Whether a terminal takes Inbox cards. */
  inbox: "herdr.inbox",
  /** The artifact a terminal is showing. */
  show: "herdr.show",
};

/** The roles a task's terminals carry; a helper never becomes a second worker. */
export const ROLES = ["driver", "worker", "helper", "reviewer", "verifier", "coordinator"];
export const HELPER_ROLES = ["reviewer", "verifier", "helper"];

/** A task's label value: the list's slug and the task's id. */
export const taskKey = (slug, id) => `${slug}#${id}`;

/** The list slug and id a task label names, or null when it names no task. */
export function parseTaskKey(value) {
  const match = /^(.*)#(\d+)$/.exec(String(value ?? ""));
  return match ? { slug: match[1], id: Number(match[2]) } : null;
}

/** A terminal's label, or undefined. */
export const label = (terminal, name) => terminal?.labels?.[LABELS[name]];
