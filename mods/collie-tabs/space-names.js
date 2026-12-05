import { run } from "herdr";
import { spaces, terminals } from "./live.js";
import { coordinatorTab } from "./coordinator.js";
import { LABELS } from "./core/labels.js";

// An unnamed space is called after its first terminal and follows it. In a space with a
// coordinator (often parked in a chat, so without a pane) that first terminal can be a task's
// worker in its worktree, and the space would turn into "task-3-...". So such a space keeps the
// name it has: given once, as Herdr's own name for it (its folder's, when a worker has already
// taken over, or when Herdr's is "~": "Home" at home, else the folder's).
const pinned = new Set();
export function keepSpaceNames() {
  for (const s of spaces()) {
    if (s.named || pinned.has(s.id) || !s.tabs?.length) continue;
    const m = s.machine ?? null;
    const local = (id) => (m && String(id).startsWith(`${m}/`) ? String(id).slice(m.length + 1) : id);
    const tasks = terminals().some((k) => k.state === "live" && k.labels?.[LABELS.task] && k.labels?.[LABELS.space] === local(s.id)
      && (k.address.includes("/") ? k.address.split("/")[0] : null) === m);
    if (!tasks && !coordinatorTab(s)) continue;
    const parts = String(s.folder ?? "").split("/").filter(Boolean);
    const atHome = /^(home\/[^/]+|Users\/[^/]+|root)$/.test(parts.join("/"));
    const base = atHome ? "Home" : parts.pop();
    const name = (tasks || s.name === "~") && base ? base : s.name;
    if (!name) continue;
    pinned.add(s.id);
    run("space.rename", { id: s.id, name });
  }
}
