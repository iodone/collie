import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { props, closeOverlay, exec, run, theme } from "herdr";
import { dialogFooter } from "./lib/ui.js";
import { parseWorktreeList, removeWorktrees } from "./core/worktrees.js";

import { guardView } from "./lib/log.js";

class CloseSpace extends View {
  init() { this.busy = false; this.error = ""; }

  async cleanup() {
    const space = props().space;
    const on = space.machine ? { on: space.machine } : {};
    // A Space whose folder is not a repository has no worktrees to remove: git's "not a git
    // repository (or any of the parent directories)" must not block closing it. Every other
    // failure — including a broken gitdir — still stops the close.
    if (!space.folder) return;
    const listed = await exec("git", ["-C", space.folder, "worktree", "list", "--porcelain"], on);
    if (listed.code !== 0) {
      const reason = listed.stderr.trim();
      if (/not a git repository \(or any of the parent directories\)/i.test(reason)) return;
      throw new Error(reason || `Can't list worktrees for ${space.name}.`);
    }
    const records = parseWorktreeList(listed.stdout);
    await removeWorktrees(records, async (worktree) => {
      if (worktree.remove) {
        const removed = await exec("git", ["-C", space.folder, "worktree", "remove", worktree.path], on);
        return removed.code === 0 ? {} : { error: new Error(removed.stderr.trim() || `Can't remove ${worktree.path}.`) };
      }
      const status = await exec("git", ["-C", worktree.path, "status", "--porcelain"], on);
      if (status.code !== 0) return { error: new Error(`Can't inspect ${worktree.path}.`) };
      if (status.stdout.trim()) return { error: new Error(`${worktree.path} has uncommitted or untracked files.`) };
      return {};
    });
    if (records.slice(1).some((record) => record.prunable)) {
      const pruned = await exec("git", ["-C", space.folder, "worktree", "prune"], on);
      if (pruned.code !== 0) throw new Error(pruned.stderr.trim() || `Can't prune stale worktrees for ${space.name}.`);
    }
  }

  confirm(cx) {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    cx.spawn(async (cx) => {
      try {
        await this.cleanup();
        const space = props().space, overlay = props().overlay;
        run("space.close", { id: space.id, confirmed: true });
        closeOverlay(overlay);
      } catch (error) {
        this.error = String(error?.message ?? error);
        this.busy = false;
        cx.notify();
      }
    });
  }

  render(cx) {
    const t = theme(), space = props()?.space ?? { id: "", name: "Space", folder: "", machine: null };
    return v_flex().size_full().items_start().justify_start().p(16).gap(10).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(div().font_semibold().child(`Close “${space.name}”?`))
      .child(div().text_color(t.muted).child("Its tabs close and every program in them ends."))
      .child(div().text_color(t.blocked).child("Closing this Space also removes all of its worktrees."))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(div().flex_1())
      .child(dialogFooter({ onCancel: () => closeOverlay(props().overlay), primary: {
        id: "confirm-close-space", label: this.busy ? "Closing…" : "Close Space", kind: "danger",
        disabled: this.busy, onClick: (_e, clickCx) => this.confirm(clickCx),
      } }));
  }
}

export default guardView(CloseSpace, "collie-close-space");
