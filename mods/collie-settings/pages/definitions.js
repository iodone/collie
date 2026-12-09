// The definitions pages of the settings window: drawing only. Every function takes the view
// it draws for, so the state and the writes stay in main.js.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, Textarea } from "gpui-base";
import { home } from "herdr";
import { TEXT, RADIUS, H, button, copyable, menuRow, dialogFooter, pageHeading } from "../lib/ui.js";

export function definitionFiles(owner, kind) {
    return (kind === "roles" ? owner.roles : owner.playbooks).filter((item) => item.origin === "config").map((item) => item.file);
}

export function definitionDirectory(owner, kind) {
    const first = owner.definitionFiles(kind)[0];
    return first ? first.slice(0, first.lastIndexOf("/")) : `${home()}/.config/collie/${kind}`;
}

export function editorTab(owner, t, id, label, on, cx, { prefix = "definition-tab", onPick = null } = {}) {
    return h_flex().id(`${prefix}-${id}`).h(30).px(12).gap(6).items_center().rounded(RADIUS.card).cursor_pointer()
      .text_size(TEXT.body).when(on, (el) => el.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((e, c) => { c.stop_propagation(); if (onPick) onPick(id, c); else owner.viewTab = id; c.notify(); })
      .child(copyable(label, { size: TEXT.body, color: on ? t.foreground : t.muted }));
}

export function deleteConfirm(owner, t, cx) {
    const doc = owner.doc;
    if (!doc) return div();
    const noun = doc.kind === "roles" ? "role" : "playbook";
    return div().absolute().inset_0().flex().items_center().justify_center().bg(t.background)
      .on_click((_e, c) => { c.stop_propagation(); owner.confirmDelete = false; c.notify(); })
      .child(v_flex().id("delete-confirm").w(440).rounded(12).border_1().border_color(t.border).bg(t.popover).p(18).gap(8)
        .on_click((_e, c) => c.stop_propagation())
        .child(div().text_size(TEXT.title).font_semibold().text_color(t.foreground).child(copyable(`Delete ${noun}?`, { size: TEXT.title, color: t.foreground })))
        .child(div().text_size(TEXT.label).line_height("18px").text_color(t.muted)
          .child(copyable(`This removes ${owner.fileName(doc.file)} from ~/.config/collie/${doc.kind}. It cannot be undone.`, { size: TEXT.label, color: t.muted })))
        .child(div().h(8))
        .child(dialogFooter({
          onCancel: (_e, cx) => { owner.confirmDelete = false; cx.notify(); },
          primary: { id: "delete-confirm-yes", label: `Delete ${noun}`, onClick: (_e, cx) => owner.deleteDefinition(cx) },
        })));
}

export function definitionEditor(owner, t, kind, cx) {
    const doc = owner.doc;
    if (!doc || doc.kind !== kind) return v_flex().pt(14).text_size(TEXT.label).text_color(t.dim)
      .child(copyable(`选择一个 ${kind === "roles" ? "role" : "playbook"}，或新建一个。`, { size: TEXT.label, color: t.dim }));
    const showRunner = kind === "roles" && Boolean(doc.roleId) && owner.viewTab !== "prompt";
    const active = showRunner ? "runner" : "prompt";
    return v_flex().w_full().pt(14).gap(10)
      .child(h_flex().w_full().items_center().gap(8)
        .child(div().w(300).h(H.sm).flex_none().px(6).flex().items_center().rounded(RADIUS.control)
          .hover((s) => s.bg(t.hover)).child(Input.new(owner.fileNameInput).text_size(TEXT.label)))
        .child(div().flex_1())
        .when(Boolean(owner.savedAt), (el) => el.child(owner.saved()))
        .child(button("definition-delete", "Delete", { kind: "secondary", onClick: (_e, cx) => owner.requestDelete(cx) }))
        .child(button("definition-cancel", "Cancel", { kind: "plain", onClick: (_e, cx) => { owner.doc = null; owner.definitionError = null; owner.confirmDelete = false; cx.notify(); } }))
        .child(button("definition-save", "Save", { kind: "primary", onClick: (_e, cx) => owner.saveDefinition(cx) })))
      .child(v_flex().gap(0)
        .child(h_flex().h(34).gap(2).items_end()
          .when(kind === "roles", (el) => el.child(owner.editorTab(t, "runner", "Runner", active === "runner", cx)))
          .child(owner.editorTab(t, "prompt", "Prompt", active === "prompt", cx)))
        .child(div().h(1).flex_none().mt(6).bg(t.border)))
      .when(active === "runner", (el) => el.child(v_flex().pt(12).pb(20)
        .child(owner.runnerRows(t, doc.roleId))))
      .when(active === "prompt", (el) => el.child(v_flex().pt(12).pb(20)
        .child(div().w_full().rounded(RADIUS.card).border_1().border_color(t.input).bg(t.raised).p(8)
          .child(Textarea.new(owner.fileEditor).w_full().h(440).text_size(TEXT.body)))))
      .when(owner.definitionError, (el) => el.child(div().pt(2).text_size(TEXT.label).text_color(t.ansi1).child(owner.definitionError)));
}

export function filePicker(owner, t, kind, files, cx) {
    const key = kind;
    const picked = owner.picks[key];
    const title = kind === "roles" ? "Roles" : "Playbooks";
    const open = owner.menu === key;
    return v_flex().gap(6).py(10).border_b(1).border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(title, { size: TEXT.body, color: t.foreground })))
        .child(div().flex_1().min_w(0).text_size(TEXT.label).text_color(t.dim).child(copyable(owner.definitionDirectory(kind), { size: TEXT.label, color: t.dim })))
        .child(h_flex().id(`pick-${key}`).h(H.sm).px(8).gap(6).items_center().rounded(RADIUS.control).border_1().border_color(t.input).bg(t.raised).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, c) => { c.stop_propagation(); owner.menu = open ? null : key; c.notify(); })
          .child(div().min_w(110).max_w(220).truncate().text_size(TEXT.label).text_color(picked ? t.foreground : t.dim).child(copyable(picked ? owner.fileName(picked) : "Select file", { size: TEXT.label, color: picked ? t.foreground : t.dim })))
          .child(svg("mods/collie-chrome/chevron-down.svg").size(12).text_color(t.dim)))
        .child(button(`new-${key}`, "New", { kind: "secondary", onClick: (_e, c) => owner.createNewDefinition(kind, c) })))
      .when(open, (el) => el.child(v_flex().w_full().p(4).rounded(RADIUS.card).border_1().border_color(t.border).bg(t.popover)
        .when(!files.length, (x) => x.child(div().px(8).py(6).text_size(TEXT.label).text_color(t.dim).child(copyable("没有可显示的文件。", { size: TEXT.label, color: t.dim }))))
        .children(files.map((file) => menuRow(`pick-${key}-${file}`, owner.fileName(file), { check: picked === file, onClick: (_e, c) => {
          owner.openDefinition(kind, file, c); c.notify();
        } })))));
}

export function definitionPage(owner, t, kind, cx) {
    const title = kind === "roles" ? "Roles" : "Playbooks";
    const label = kind === "roles" ? "角色" : "工作流程";
    return v_flex()
      .child(pageHeading(title, `用户级${label}全部存放在 ~/.config/collie/${kind}；可以直接编辑或新建。`))
      .child(owner.filePicker(t, kind, owner.definitionFiles(kind), cx))
      .child(owner.definitionEditor(t, kind, cx));
}
