// The herdr labels Collie writes and reads: one place that knows their names and shapes.
// Pure: nothing here touches herdr.
//
// A label is the join between Collie's work and Herdr's resources, so a name that drifts is an
// agent that disappears from a list. Everything that writes or reads one of these goes through
// this module; test/labels.test.ts fails when a literal appears anywhere else.

export type Json = Record<string, any>;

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
} as const;

export type LabelName = keyof typeof LABELS;

/** The roles a task's terminals carry; a helper never becomes a second worker. */
export const ROLES = ["driver", "worker", "helper", "reviewer", "verifier", "coordinator"] as const;
export const HELPER_ROLES = ["reviewer", "verifier", "helper"] as const;

/** A task's label value: the list's slug and the task's id. */
export const taskKey = (slug: string, id: number | string): string => `${slug}#${id}`;

/** The list slug and id a task label names, or null when it names no task. */
export function parseTaskKey(value: unknown): { slug: string; id: number } | null {
  const match = /^(.*)#(\d+)$/.exec(String(value ?? ""));
  return match ? { slug: match[1], id: Number(match[2]) } : null;
}

/** `--label k=v` arguments for `hc run`, in a stable order. */
export function labelArgs(labels: Partial<Record<LabelName, string>>): string[] {
  return Object.entries(labels)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .sort(([a], [b]) => (LABELS[a] < LABELS[b] ? -1 : 1))
    .flatMap(([name, value]) => ["--label", `${LABELS[name as LabelName]}=${value}`]);
}

/** A terminal's label, or undefined. */
export const label = (terminal: Json, name: LabelName): string | undefined => terminal?.labels?.[LABELS[name]];
