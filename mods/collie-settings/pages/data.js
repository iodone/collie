// The settings window's fixed data: the choices and key lists the pages draw with. What the
// service knows comes from the service (`/settings/snapshot`), not from a file.
export const sectionIcon = "mods/collie-chrome/network.svg";
const LEVELS = { off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max", persistent: "Persistent", auto: "Auto" };
const pairs = (ids) => ids.map((id) => [id, LEVELS[id]]);
export const EFFORTS = {
  claude: pairs(["low", "medium", "high", "xhigh", "max"]),
  codex: pairs(["low", "medium", "high", "xhigh"]),
  omp: pairs(["off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent", "auto"]),
  pi: pairs(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
};
export const AGENTS = [["claude", "Claude"], ["codex", "Codex"], ["omp", "oh-my-pi"], ["pi", "Pi"]];
export const TASK_ROWS = [
  ["max_running", "Tasks at once",
    "More than this wait in the queue and start by themselves. Counted per folder.", "number"],
  ["base", "Base branch",
    "New tasks branch from it and their delivery is compared against it. Empty or missing: the branch the folder has checked out.", "text"],
  ["start_notes", "Before you start",
    "Steps the driver does before the work, and again on every continuation.", "multiline"],
  ["finish_notes", "Before you say ready",
    "Steps the driver does before it delivers its Receipt.", "multiline"],
];
export const NOTIFY_ROWS = [
  ["level", "Notify",
    "What reaches you from this space's Assistant. Tasks always alert.", "level"],
  ["alerts", "Alerts on this device",
    "Off: this device gets no alerts.", "toggle"],
];
export const MACHINE_ROWS = [
  ["start_memory", "Memory busy above",
    "New tasks there wait while more memory is in use.", "percent", 10, 100, 5],
  ["start_load", "CPU busy above",
    "The 1-minute load, as a share of all its cores.", "load", 25, 400, 25],
  ["start_disk", "Disk busy above",
    "Its home or /tmp, whichever is fuller.", "percent", 10, 100, 5],
  ["low_priority", "Workers run at low priority",
    "Task agents start below the Assistant and your apps, and are ended first when memory runs out.", "toggle"],
  ["worker_memory", "Memory cap per worker",
    "A worker over it is slowed down, not ended. Applies to tasks started after a change.", "gb", 0, null, 1],
];
export const SOURCE_WORD = {
  default: "Default",
  everywhere: "Everywhere",
  machine: "This machine",
  space: "This Space",
};
