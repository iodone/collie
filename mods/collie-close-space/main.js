import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, exec, run, theme } from "herdr";
import { parseWorktreeList } from "./core/worktrees.js";

export default class CloseSpace extends View {
  init() { this.busy = false; this.error = ""; }

  async cleanup() {
    const space = props().space;
    const on = space.machine ? { on: space.machine } : {};
    const listed = await exec("git", ["-C", space.folder, "worktree", "list", "--porcelain"], on);
    if (listed.code !== 0) return;
    for (const worktree of parseWorktreeList(listed.stdout).slice(1)) {
      const status = await exec("git", ["-C", worktree.path, "status", "--porcelain"], on);
      if (status.code !== 0) throw new Error(`Can't inspect ${worktree.path}.`);
      if (status.stdout.trim()) throw new Error(`${worktree.path} has uncommitted or untracked files.`);
      const removed = await exec("git", ["-C", space.folder, "worktree", "remove", worktree.path], on);
      if (removed.code !== 0) throw new Error(removed.stderr.trim() || `Can't remove ${worktree.path}.`);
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
    const button = (id, label, primary, action) => h_flex().id(id).h(30).px(12).items_center().rounded(7).border_1()
      .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).cursor_pointer()
      .on_click((e, cx) => { cx.stop_propagation(); action(cx); }).child(label);
    return v_flex().size_full().justify_center().p(20).gap(12).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(div().text_size(15).font_semibold().child(`Close “${space.name}”?`))
      .child(div().text_color(t.muted).child("Its tabs close and every program in them ends."))
      .child(div().text_color(t.blocked).child("Closing this Space also removes all of its worktrees."))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(h_flex().gap(8).justify_end()
        .child(button("cancel-close-space", "Cancel", false, () => closeOverlay(props().overlay)))
        .child(button("confirm-close-space", this.busy ? "Closing…" : "Close Space", true, (cx) => this.confirm(cx))));
  }
}
