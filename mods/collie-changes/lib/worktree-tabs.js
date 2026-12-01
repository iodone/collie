import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run, theme } from "herdr";

// Files and Changes are two views of one checkout. Switching this tab never
// changes selectedWorktree, so both views keep the same directory context.
export function worktreeTabs(active) {
  const t = theme();
  const tab = (id, label) => h_flex().id(`${active}-tab-${id}`).h(24).px(8).items_center().rounded(6)
    .text_size(12).bg(active === id ? t.selected : t.background)
    .text_color(active === id ? t.foreground : t.muted).cursor_pointer()
    .when(active === id, (el) => el.font_medium())
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click(() => run("layout.select", { stack: "panel-body", child: id }))
    .child(div().child(label));
  return h_flex().id(`worktree-tabs-${active}`).flex_none().gap(2).items_center()
    .child(tab("files", "Files"))
    .child(tab("changes", "Changes"));
}
