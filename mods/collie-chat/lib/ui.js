// The UI building blocks every mod draws with: one size system, one red/green/amber, and the
// few controls the app repeats (buttons, switch, segmented control, menu row, headings, card
// header, dialog footer, hover). lib/UI.md lists them and the rules.
// Shared: the source is lib/ui.js; bin/collie-sync copies it into each mod in lib/COPIES.
// Edit lib/ui.js, never a mod's copy, then run bin/collie-sync.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, TextView } from "gpui-base";
import { settings, theme, notify, spaces } from "herdr";
import { H, TEXT, RADIUS, STATUS } from "./tokens.js";
import { LABELS } from "../core/labels.js";
export { H, TEXT, RADIUS } from "./tokens.js";

// Status colors -----------------------------------------------------------
// Shepherdr's own, light and dark, the same as the task dots (dot.js uses these): red needs
// you (and alerts), green ready, amber working.
const dark = () => settings()?.dark !== false;
const status = (name) => STATUS[dark() ? "dark" : "light"][name];
export const red = () => status("needs");
export const green = () => status("ready");
export const amber = () => status("working");
// Text on a red, green or amber fill: white on light's deep fills, black on dark's bright ones
// (Shepherdr's AttentionBadge).
export const onStatus = () => status("onStatus");

// Copyable text ----------------------------------------------------------------
// Every word a mod draws goes through this: a TextView, so it can be selected and copied.
// A TextView does not inherit its parent's colour, so the colour is always passed.
let textSeq = 0;
// Clickable labels stay non-selectable until the pointer has been held (collie-chat arms this
// after 400ms): a click must not drop a text caret, while holding enters text selection.
// A control label stays non-selectable (and keeps its parent's hand cursor) unless the owning
// mod explicitly arms text selection with setSelectArmed(true).
let selectArmed = false;
export function setSelectArmed(value) { selectArmed = Boolean(value); }
// One mod's pages share the clipboard target: a selection made in Inbox is copied through the
// Chat pane's cmd-c handler when the focused pane is Chat.
let remembered = "";
export function rememberSelection(selection) {
  const text = typeof selection?.text === "string" ? selection.text : "";
  if (text.trim()) remembered = text;
}
export function rememberedSelection() { return remembered; }
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
const hashText = (value) => { let h = 0; for (const ch of String(value ?? "")) h = (h * 31 + ch.codePointAt(0)) >>> 0; return h.toString(36); };
// Every word a mod draws is a selectable TextView by default: users expect to drag-select any
// visible text and copy it with Cmd+C. Callers may still pass `select: false` for a control
// whose text must not take selection (none currently do).
export function copyable(value, { size = TEXT.label, color = null, mono = false, select = true, control = false } = {}) {
  if (typeof value !== "string") return value;
  const on = control ? selectArmed : select;
  let el = TextView.html(`ui-text-${hashText(value)}-${textSeq++}`, `<span>${escapeHtml(value)}</span>`)
    .selectable(on).text_size(size);
  // A clickable control's own label inherits the parent's hand cursor until selection is armed;
  // ordinary text keeps the default arrow cursor.
  if (control) { if (on) el = el.cursor_text(); } else el = el.cursor_default();
  if (color) el = el.text_color(color);
  return mono ? el.font_family("JetBrains Mono") : el;
}

// Icon and copy actions -------------------------------------------------------
// One icon action in a row: no label, no dialog.
export function iconButton(id, icon, onClick) {
  const t = theme();
  return div().id(id).size(H.sm).flex_none().flex().items_center().justify_center().rounded(RADIUS.control).cursor_pointer()
    .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); })
    .child(svg(icon).size(14));
}

// Copy, and say so: the icon becomes a check, and `word` shows "copied" beside it.
export function copyButton(id, text, { done = false, onCopy = null, word = true } = {}) {
  const t = theme();
  return h_flex().gap(4).items_center()
    .when(word && done, (el) => el.child(div().text_size(TEXT.id).text_color(t.dim).child(copyable("copied", { size: TEXT.id, color: t.dim }))))
    .child(iconButton(id, done ? "mods/collie-chrome/check.svg" : "mods/collie-chrome/copy.svg", onCopy));
}

// Hover and pointer --------------------------------------------------------
// Only what a click does something on gets the pointer and a hover; everything else gets
// neither. The hover is a rounded 8 background. `el` needs an id.
export function clickable(el, onClick, { radius = RADIUS.card } = {}) {
  const t = theme();
  return el.rounded(radius).cursor_pointer().hover((s) => s.bg(t.hover))
    .on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); cx.notify(); });
}

// Buttons -------------------------------------------------------------------
// kind: "primary" (solid; one per panel or dialog), "secondary" (bordered), "danger"
// (same geometry, destructive color), "plain" (words only). size: "xs" 20 (in a row's second line), "sm" 24 or "lg" 32. Sized
// to its words, never cut.
// opts: { kind, size, icon (an svg path), disabled, onClick }.
export function button(id, label, { kind = "secondary", size = "sm", icon = null, disabled = false, onClick = null } = {}) {
  const t = theme();
  const lg = size === "lg", xs = size === "xs";
  const h = lg ? H.lg : xs ? H.xs : H.sm;
  const iconSize = lg ? 16 : xs ? 12 : 14;
  const pad = lg ? 12 : xs ? 6 : 8;
  const live = !disabled && Boolean(onClick);
  const color = kind === "primary" ? t.solid_foreground : kind === "danger" ? t.blocked : kind === "plain" ? t.muted : t.foreground;
  return h_flex().id(id).h(h).flex_none().gap(6).items_center().rounded(RADIUS.control).whitespace_nowrap()
    .text_size(lg ? TEXT.body : TEXT.label).font_medium()
    // An icon's side is padded like its top, so it sits square in the corner.
    .pl(icon ? (h - iconSize) / 2 : pad).pr(pad)
    .when(kind === "primary", (el) => el.bg(t.solid).text_color(t.solid_foreground).when(live, (el) => el.hover((s) => s.opacity(0.88))))
    .when(kind === "secondary", (el) => el.border_1().border_color(t.input).bg(t.raised).text_color(t.foreground)
      .when(live, (el) => el.hover((s) => s.bg(t.hover))))
    .when(kind === "danger", (el) => el.border_1().border_color(t.blocked).bg(t.blocked + "26").text_color(t.blocked)
      .when(live, (el) => el.hover((s) => s.bg(t.hover))))
    .when(kind === "plain", (el) => el.text_color(t.muted).when(live, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground))))
    .when(disabled, (el) => el.opacity(0.5))
    .when(live, (el) => el.cursor_pointer().on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); cx.notify(); }))
    .when(Boolean(icon), (el) => el.child(svg(icon).size(iconSize).flex_none()))
    .child(copyable(label, { size: lg ? TEXT.body : TEXT.label, color, control: true }));
}

// A quiet text link (card headers, "Show all"): muted, foreground on hover, sized to its words.
export function link(id, label, onClick) {
  const t = theme();
  return div().id(id).flex_none().whitespace_nowrap().text_size(TEXT.label).text_color(t.muted).cursor_pointer()
    .hover((s) => s.text_color(t.foreground))
    .on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); cx.notify(); })
    .child(copyable(label, { size: TEXT.label, color: t.muted, control: true }));
}

// Switch ---------------------------------------------------------------------
// On: the accent track, the knob at the right. 36 × 20.
export function toggleSwitch(id, on, onToggle, { disabled = false } = {}) {
  const t = theme();
  return div().id(id).w(36).h(20).flex_none().rounded(10).p(2).flex().bg(on ? t.accent : t.hover)
    .when(on, (el) => el.justify_end())
    .when(disabled, (el) => el.opacity(0.5))
    .when(!disabled, (el) => el.cursor_pointer().on_click((e, cx) => { cx.stop_propagation(); onToggle(!on, e, cx); cx.notify(); }))
    .child(div().w(16).h(16).rounded(8).bg(on ? t.accent_foreground : t.muted));
}

// Segmented control ----------------------------------------------------------
// options: [[value, label, { disabled }?], ...]. Every segment is as wide as its words and
// never cut; `fill` stretches the segments over the row (still never narrower than their words).
// A disabled segment is dim and takes no click.
// opts: { size: "sm" 24 | "lg" 32, disabled, fill }.
export function segmented(id, options, value, onPick, { size = "sm", disabled = false, fill = false } = {}) {
  const t = theme();
  // Herdr's own segmented control: a bordered well, the picked segment a raised box of its own.
  return h_flex().h(size === "lg" ? H.lg : H.sm).flex_none().p(3).gap(2).rounded(RADIUS.card)
    .border_1().border_color(t.border).bg(t.background)
    .when(fill, (el) => el.w_full())
    .when(disabled, (el) => el.opacity(0.5))
    .children(options.map(([v, label, o]) => {
      const on = v === value, off = disabled || Boolean(o?.disabled);
      return h_flex().id(`${id}-${v}`).h_full().px(10).justify_center().items_center().rounded(RADIUS.control)
        .whitespace_nowrap().text_size(TEXT.label)
        // Every segment carries a border so nothing moves when the pick changes one.
        .border_1().border_color(on ? t.border : t.background)
        .when(fill, (el) => el.flex_1())
        .when(!fill, (el) => el.flex_none())
        .when(on, (el) => el.bg(t.raised).text_color(t.foreground).font_medium())
        .when(!on && Boolean(o?.disabled), (el) => el.text_color(t.dim).opacity(0.6))
        .when(!on && !o?.disabled, (el) => el.text_color(t.muted))
        .when(!on && !off, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click((e, cx) => { cx.stop_propagation(); onPick(v, e, cx); cx.notify(); }))
        .child(copyable(label, { size: TEXT.label, color: on ? t.foreground : o?.disabled ? t.dim : t.muted, control: true }));
    }));
}

// Menu row -------------------------------------------------------------------
// A popup menu's row, 32 tall (Shepherdr's MenuItem): a 16 icon (or its empty slot, so labels
// line up), the label, a dim hint, and a check at the right when `check` is true (a choice
// list; false keeps the check's slot). opts: { icon, hint, check, danger, disabled, onClick }.
export function menuRow(id, label, { icon = null, hint = null, check = null, danger = false, disabled = false, onClick = null } = {}) {
  const t = theme();
  const live = !disabled && Boolean(onClick);
  return h_flex().id(id).h(32).w_full().flex_none().px(8).gap(8).items_center().rounded(RADIUS.control)
    .text_size(TEXT.body).text_color(disabled ? t.dim : danger ? red() : t.foreground)
    .when(live, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); cx.notify(); }))
    .child(div().size(16).flex_none().flex().items_center().justify_center()
      .when(Boolean(icon), (el) => el.child(svg(icon).size(16).text_color(danger ? red() : t.muted))))
    .child(div().flex_1().min_w(0).truncate().child(copyable(label, { size: TEXT.body, color: disabled ? t.dim : danger ? red() : t.foreground, control: true })))
    .when(Boolean(hint), (el) => el.child(div().flex_none().pl(8).text_size(TEXT.label).text_color(t.dim).child(copyable(hint, { size: TEXT.label, color: t.dim, control: true }))))
    .when(check !== null, (el) => el.child(div().size(16).flex_none()
      .when(check, (el) => el.child(svg("mods/collie-chrome/check.svg").size(16).text_color(t.foreground)))));
}

// Headings -----------------------------------------------------------------------
// A small dim heading over a group (Shepherdr's Section): 12, medium, sentence case, never
// uppercase. `right` (an element, e.g. a count) sits at the far right.
export function heading(text, right = null) {
  const t = theme();
  return h_flex().h(28).flex_none().gap(8).items_center().justify_between().text_size(TEXT.label).font_medium().text_color(t.dim)
    .child(div().min_w(0).truncate().child(copyable(text, { size: TEXT.label, color: t.dim })))
    .when(Boolean(right), (el) => el.child(div().flex_none().child(right)));
}

// A card's header: the title at the left (13, medium), its links or small buttons at the right.
// `title` may be text or an element; `actions` is a list of elements (link(), button()).
export function cardHeader(title, actions = []) {
  const t = theme();
  return h_flex().w_full().flex_none().gap(12).items_center()
    .child(div().flex_1().min_w(0).truncate().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(title, { size: TEXT.body, color: t.foreground })))
    .when(actions.length > 0, (el) => el.child(h_flex().flex_none().gap(12).items_center().children(actions)));
}

// A dialog's footer, 32 tall: an optional dim note at the left (`error` turns it red), then a
// bordered Cancel and one primary or danger action. No "Esc" hint: Esc closing a dialog goes unsaid.
// opts: { onCancel, primary: { id, label, onClick, disabled, kind }, cancelLabel, note, error }.
export function dialogFooter({ onCancel, primary, cancelLabel = "Cancel", note = "", error = false }) {
  const t = theme();
  return h_flex().h(H.lg).w_full().flex_none().gap(8).items_center()
    .child(div().flex_1().min_w(0).truncate().text_size(TEXT.label).text_color(error ? red() : t.dim).child(copyable(note || "", { size: TEXT.label, color: error ? red() : t.dim, select: true })))
    .child(button("dialog-cancel", cancelLabel, { kind: "secondary", size: "lg", onClick: onCancel }))
    .when(Boolean(primary), (el) => el.child(button(primary.id ?? "dialog-primary", primary.label,
      { kind: primary.kind ?? "primary", size: "lg", disabled: primary.disabled, onClick: primary.onClick })));
}

// Count badge ------------------------------------------------------------------------------
// The count badge on Tasks, tabs and spaces, as Shepherdr's AttentionBadge: Needs you alone a red
// dot, Ready alone a green one, both one oval split down the middle (red Needs you left, green
// Ready right, a 1px line between in `line`, the color behind the badge). Always 16 tall, so a
// row never jumps when the badge changes kind; each count stops at 9+. 11px digits are an even
// number of pixels tall, so they centre; a lone "1" is narrow with its flag on the left, so it
// moves right a pixel to look centred.
export function countBadge(need, ready, line) {
  const num = (n) => div().line_height("16px").when(n === 1, (el) => el.ml(1)).child(copyable(n > 9 ? "9+" : String(n), { size: TEXT.id, color: onStatus() }));
  const part = (n, bg) => div().h(16).flex().items_center().justify_center().bg(bg).child(num(n));
  const badge = h_flex().h(16).flex_none().text_color(onStatus()).text_size(TEXT.id).font_semibold();
  if (need > 0 && ready > 0)
    return badge.child(part(need, red()).w(need > 9 ? 19 : 15).rounded_l(8)).child(div().w(1).h(16).bg(line))
      .child(part(ready, green()).w(ready > 9 ? 19 : 15).rounded_r(8));
  const n = need || ready;
  return badge.child(part(n, need ? red() : green()).min_w(16).px(n > 9 ? 4 : 0).rounded(8));
}

// Settings ---------------------------------------------------------------------------------
// Collie's own window is mods/collie-settings (the chrome's "Collie settings" row): mods open it
// with openOverlay itself, so lib/ui.js keeps no wrapper for it.

// Toasts -------------------------------------------------------------------------------------
// Everything that reaches the person as a toast goes through toast(), which is Herdr's own
// notify(): one title format for what an agent says ("Driver@HERD-4 · what", "~ Assistant · what").
// n: { title, body, level: "info" | "success" | "warning" | "error" | "alert", action: { name,
// args }, timeout (ms) }. "alert" is an agent saying it can't wait, or needing the person: red.
export function toast(n) {
  return notify({ ...n, level: n.level === "alert" ? "error" : n.level ?? "info" });
}

// Who a toast is from: a task's role, a Assistant by its space, anything else by its program.
// (terminals()); task: a task ref when known.
export function toastWho(k, task = null) {
  const l = k?.labels ?? {};
  const m = String(k?.address ?? "").includes("/") ? k.address.split("/")[0] : null;
  const ref = task ?? (l[LABELS.task] ? (/^(?:[a-z]+-)?([a-z][a-z0-9]*)-(\d+)/.exec(k?.name ?? "")?.slice(1, 3).join("-") ?? "").toUpperCase() : "");
  if (ref) {
    const role = l[LABELS.role] === "reviewer" || l[LABELS.role] === "verifier" ? `${l[LABELS.role][0].toUpperCase()}${l[LABELS.role].slice(1)}` : l[LABELS.role] === "helper" ? "Worker" : "Driver";
    return `${role}@${ref}${m ? ` on ${m}` : ""}`;
  }
  if (l[LABELS.role] === "assistant") {
    const id = l[LABELS.assistantSpace] ?? l[LABELS.space];
    const name = id && spaces().find((s) => s.id === (m ? `${m}/${id}` : id))?.name;
    return name ? `${name} Assistant` : "Assistant";
  }
  return k?.program?.name ?? "Agent";
}

// An error in plain words, for a toast's body (its title says what failed): the last line,
// without a program's name or "Error:", as a sentence. A bare "<tool> failed" or an exit code
// says nothing, so it gives "" (the toast then has no body).
export function plainError(e) {
  let s = String(e?.message ?? e ?? "").trim().split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
  s = s.replace(/^(uncaught\s+)?(\w*error|herdr-[\w-]+|hc|fatal)\s*:\s*/i, "").trim();
  // Hints for agents ("`collie-artifact list` shows them.") aren't for the person.
  s = s.split(/(?<=[.!?])\s+/).filter((x) => !x.includes("`")).join(" ").trim();
  if (!s || /^[\w. -]+ failed\.?$/i.test(s) || /^(exit(ed)?( with)?( code| status)?|status|code)\s*:?\s*\d+\.?$/i.test(s)) return "";
  if (/timed? ?out|no answer within/i.test(s)) return "It didn't answer in time. Try again.";
  if (/connection refused|unreachable|cannot reach|could not resolve|no route to host/i.test(s)) return "Couldn't reach that machine. Check that it's on, then try again.";
  if (/permission denied|EACCES/i.test(s)) return "Herdr isn't allowed to do that there.";
  s = s[0].toUpperCase() + s.slice(1);
  return /[.!?…]$/.test(s) ? s : `${s}.`;
}

export function settingRow(title, about, control, under = null) {
  const t = theme();
    return v_flex().w_full().gap(10).py(12).border_b(1).border_color(t.border)
      .child(h_flex().w_full().gap(16).items_center()
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(title, { size: TEXT.body, color: t.foreground })))
          .child(div().text_size(TEXT.label).line_height("17px").text_color(t.dim).child(copyable(about, { color: t.dim })))
          .when(Boolean(under), (el) => el.child(under)))
        .child(div().flex_none().child(control)));
}

export function field(label, state, hint = null) {
  const t = theme();
    return v_flex().gap(3).py(7).child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(label, { color: t.dim })))
      .child(div().w(320).child(Input.new(state).text_size(TEXT.label)))
      .when(Boolean(hint), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(hint, { color: t.dim }))));
}

export function pageHeading(title, about = null) {
  const t = theme();
    return v_flex().pb(8).gap(4)
      .child(div().text_size(TEXT.title).font_semibold().text_color(t.foreground).child(copyable(title, { size: TEXT.title, color: t.foreground })))
      .when(Boolean(about), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(about, { color: t.dim }))));
}

  /** A section of a page: the title, its rows, and New. */
export function sectionLabel(title, right = null) {
  const t = theme();
    return h_flex().w_full().pt(14).pb(4).items_center().gap(8)
      .child(div().flex_1().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(title, { size: TEXT.body, color: t.foreground })))
      .when(Boolean(right), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(right, { color: t.dim }))));
}
