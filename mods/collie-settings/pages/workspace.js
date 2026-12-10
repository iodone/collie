// The workspace pages of the settings window: drawing only. Every function takes the view
// it draws for, so the state and the writes stay in main.js.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, Textarea } from "gpui-base";
import { home } from "herdr";
import { TEXT, RADIUS, H, button, copyable, menuRow, link, pageHeading, sectionLabel, segmented, settingRow, toggleSwitch } from "../lib/ui.js";
import { TASK_ROWS, NOTIFY_ROWS, MACHINE_ROWS, SOURCE_WORD, POLICY_MAX, VERDICT_WORD, ORIGIN_WORD } from "./data.js";

const stamp = (at) => (typeof at === "string" && at.length >= 16 ? `${at.slice(0, 10)} ${at.slice(11, 16)}` : "—");
const subjectOf = (row) => [row.object, row.title].filter(Boolean).join(" · ") || "—";

  /** The Incoming page: the picked scope, the standing instructions, and what they produced. */
export function incomingSection(owner, t) {
    const { picked, remote } = owner.scopeState();
    return v_flex()
      .child(pageHeading("Incoming", "What Collie takes on in the scope you pick."))
      .child(owner.scopeHeader(t))
      .child(owner.incomingBody(t, picked, remote));
}

  /** The instructions the Coordinator reads before every judgment, then the judgments themselves. */
export function incomingBody(owner, t, picked, remote) {
    const view = owner.workspaceBody(t);
    if (!view) return view;
    const resolved = view.policy ?? { value: "", source: "default", own: false };
    const setWord = picked ? "Set for this space" : "Set for Everywhere";
    const count = owner.policyText().length;
    const over = count > POLICY_MAX;
    return v_flex().gap(14)
      .child(settingRow("Standing instructions",
        "The Coordinator reads this before every judgment — an event from a connector, or something you say to it. Say whose work a Task is, and what it should leave alone.",
        remote ? div().w(320).text_size(TEXT.body).text_color(t.muted).whitespace_normal()
          .child(copyable(String(resolved.value ?? "") || "—", { size: TEXT.body, color: t.muted }))
          : div().w(360).child(Textarea.new(owner.policyInput()).w_full().text_size(TEXT.body)),
        owner.provenance(t, {
          id: "ws-policy", resolved, setWord, remote,
          onReset: (cx) => owner.writeSetting({ kind: "policy", key: "policy", value: null }, cx),
        })))
      .child(div().text_size(TEXT.label).text_color(over ? t.ansi1 : t.dim)
        .child(copyable(`${count} / ${POLICY_MAX} characters · written when the field loses focus`, { size: TEXT.label, color: over ? t.ansi1 : t.dim })))
      .child(owner.judgmentList(t));
}

  /** What those instructions produced lately: one row per judgment, newest first. */
export function judgmentList(owner, t) {
    if (owner.judgmentsError) {
      return div().py(12).text_size(TEXT.label).text_color(t.ansi1).child(copyable(owner.judgmentsError, { size: TEXT.label, color: t.ansi1 }));
    }
    if (!owner.judgments) return div().py(12).text_size(TEXT.label).text_color(t.dim).child(copyable("Loading judgments…", { size: TEXT.label, color: t.dim }));
    if (!owner.judgments.length) return div().py(12).text_size(TEXT.label).text_color(t.dim).child(copyable("Nothing has been judged here yet.", { size: TEXT.label, color: t.dim }));
    return v_flex().gap(10).child(sectionLabel("Judged lately"))
      .children(owner.judgments.map((row) => v_flex().gap(3).pb(10).border_b(1).border_color(t.border)
        .child(h_flex().gap(6).items_center()
          .child(div().text_size(TEXT.id).text_color(t.dim).child(copyable(stamp(row.at), { size: TEXT.id, color: t.dim })))
          .child(div().text_size(TEXT.id).text_color(t.muted).child(copyable(ORIGIN_WORD[row.origin] ?? String(row.origin ?? "—"), { size: TEXT.id, color: t.muted })))
          .child(div().px(6).py(1).rounded(4).bg(t.raised).text_size(TEXT.id)
            .text_color(row.verdict === "task" ? t.accent : row.verdict === "dismissed" ? t.dim : t.muted)
            .child(copyable(VERDICT_WORD[row.verdict] ?? String(row.verdict), { size: TEXT.id, color: t.muted })))
          .when(Boolean(row.task_ref), (el) => el.child(div().text_size(TEXT.id).text_color(t.accent).child(copyable(String(row.task_ref), { size: TEXT.id, color: t.accent })))))
        .child(div().text_size(TEXT.body).text_color(t.foreground).child(copyable(subjectOf(row), { size: TEXT.body, color: t.foreground })))
        .child(div().text_size(TEXT.label).line_height("17px").text_color(t.muted).whitespace_normal()
          .child(copyable(String(row.why || "—"), { size: TEXT.label, color: t.muted })))));
}

  /** The Task page: the picked scope, then the four Task fields. */
export function taskSection(owner, t) {
    const { picked, remote } = owner.scopeState();
    return v_flex()
      .child(pageHeading("Task", "How tasks run in the scope you pick."))
      .child(owner.scopeHeader(t))
      .child(owner.taskBody(t, picked, remote));
}

  /** The Notify page: the same scope, and what reaches the person from it. */
export function notifySection(owner, t) {
    const { picked, remote } = owner.scopeState();
    return v_flex()
      .child(pageHeading("Notify", "What reaches you, and where."))
      .child(owner.scopeHeader(t))
      .child(owner.notifyBody(t, picked, remote));
}

  /** "Applies to" and its hint lines: shared by the Task and Notify pages. */
export function scopeHeader(owner, t) {
    const { list, picked, remote, machine } = owner.scopeState();
    return v_flex()
      .child(h_flex().w_full().gap(8).pt(10).items_center()
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable("Applies to", { size: TEXT.body, color: t.foreground })))
        .child(owner.spaceControl(t, "workspace-scope", picked, owner.scopeMenuOpen, true,
          () => { owner.scopeMenuOpen = !owner.scopeMenuOpen; }))
        .when(remote, (el) => el.child(div().flex_none().px(6).py(2).rounded(5).bg(t.raised)
          .text_size(TEXT.id).text_color(t.dim).child(copyable(`${machine} · read-only`, { size: TEXT.id, color: t.dim })))))
      .when(owner.scopeMenuOpen, (el) => el.child(owner.spaceList(t, "workspace-scope", list, picked, true,
        (scope, cx) => { owner.scope = scope; owner.scopeMenuOpen = false; owner.loadWorkspace(cx); owner.scopePicked?.(cx); cx.notify(); })))
      .child(v_flex().pb(10).gap(3).border_b(1).border_color(t.border)
        .child(div().text_size(TEXT.label).line_height("17px").text_color(t.dim).child(picked
          ? "Only this space, on This computer. What it doesn't set is inherited from Everywhere."
          : "Every space, unless it sets its own."))
        .when(Boolean(picked?.folder), (el) => el.child(div().font_family("JetBrains Mono").text_size(TEXT.id)
          .text_color(t.dim).truncate().child(copyable(picked.folder, { size: TEXT.id, color: t.dim })))));
}

  /** The closed Space control, as the file picker draws its own. */
export function spaceControl(owner, t, prefix, picked, open, withEverywhere, onToggle) {
    return h_flex().id(`${prefix}-pick`).h(H.sm).px(8).gap(6).items_center().rounded(RADIUS.control)
      .border_1().border_color(t.input).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); onToggle(); cx.notify(); })
      .child(div().min_w(110).max_w(220).truncate().text_size(TEXT.label).text_color(picked ? t.foreground : t.dim)
        .child(copyable(picked ? picked.name ?? picked.id : withEverywhere ? "Everywhere" : "Pick a Space", { color: picked ? t.foreground : t.dim })))
      .child(svg("mods/collie-chrome/chevron-down.svg").size(12).text_color(t.dim));
}

  /** The expanded list: one row per Space, the picked one checked. */
export function spaceList(owner, t, prefix, list, picked, withEverywhere, onPick) {
    return v_flex().w_full().p(4).rounded(RADIUS.card).border_1().border_color(t.border).bg(t.popover)
      .when(withEverywhere, (rows) => rows.child(menuRow(`${prefix}-everywhere`, "Everywhere", {
        check: !picked, onClick: (_e, cx) => onPick(null, cx),
      })))
      .children(list.map((space) => menuRow(`${prefix}-${space.id}`, space.name ?? space.id, {
        hint: space.machine ?? null, check: space.id === picked?.id, onClick: (_e, cx) => onPick(space.id, cx),
      })));
}

  /** The Workspace page's "Applies to": the control in its row, the list under it. */
export function scopeMenu(owner, t, list, picked) {
    const open = owner.scopeMenuOpen;
    const onToggle = () => { owner.scopeMenuOpen = !open; };
    const onPick = (scope, cx) => { owner.scope = scope; owner.scopeMenuOpen = false; owner.loadWorkspace(cx); cx.notify(); };
    return v_flex().gap(6)
      .child(owner.spaceControl(t, "workspace-scope", picked, open, true, onToggle))
      .when(open, (el) => el.child(owner.spaceList(t, "workspace-scope", list, picked, true, onPick)));
}

  /** The four Task fields, each with the value in force and the layer that holds it. */
export function taskBody(owner, t, picked, remote) {
    const view = owner.workspaceBody(t);
    if (!view) return view;
    const tasks = view.tasks ?? {};
    const setWord = picked ? "Set for this space" : "Set for Everywhere";
    return v_flex().children(TASK_ROWS.map(([key, label, about, kind]) => {
      const resolved = tasks[key] ?? { value: "", source: "default", own: false };
      const control = kind === "number"
        ? owner.stepper(t, {
          id: `ws-${key}`, value: resolved?.value, min: 1, step: 1, remote,
          onChange: (value, cx) => owner.writeSetting({ key, value }, cx),
        })
        : remote ? div().w(260).text_size(TEXT.body).text_color(t.muted).whitespace_normal()
          .child(copyable(String(resolved?.value ?? "") || "—", { size: TEXT.body, color: t.muted }))
        : kind === "multiline" ? div().w(320).child(Textarea.new(owner.taskInput(key)).w_full().text_size(TEXT.body))
          : div().w(260).child(Input.new(owner.taskInput(key)).text_size(TEXT.label));
      return settingRow(label, about, control, owner.provenance(t, {
        id: `ws-${key}`, resolved, setWord, remote,
        onReset: (cx) => owner.writeSetting({ key, value: null }, cx),
      }));
    }));
}

  /** The two Notify fields, each with the value in force and the layer that holds it. */
export function notifyBody(owner, t, picked, remote) {
    const view = owner.workspaceBody(t);
    if (!view) return view;
    const notify = view.notify ?? {};
    const setWord = picked ? "Set for this space" : "Set for Everywhere";
    return v_flex().children(NOTIFY_ROWS.map(([key, label, about, kind]) => {
      const resolved = notify[key] ?? { value: null, source: "default", own: false };
      const control = kind === "level"
        ? segmented(`ws-notify-${key}`, [["all", "All"], ["needs_me", "Needs me"], ["off", "Off"]],
          String(resolved.value ?? "all"), (value, _e, cx) => owner.writeSetting({ kind: "notify", key, value }, cx),
          { disabled: remote })
        : toggleSwitch(`ws-notify-${key}`, resolved.value !== false,
          (on, _e, cx) => owner.writeSetting({ kind: "notify", key, value: on }, cx), { disabled: remote });
      return settingRow(label, about, control, owner.provenance(t, {
        id: `ws-notify-${key}`, resolved, setWord, remote,
        onReset: (cx) => owner.writeSetting({ kind: "notify", key, value: null }, cx),
      }));
    }));
}

  /** The values in force for the picked scope, or the page's own error and loading lines. */
export function workspaceBody(owner, t) {
    if (owner.workspaceError) {
      return div().py(12).text_size(TEXT.label).text_color(t.ansi1).child(owner.workspaceError);
    }
    if (!owner.workspace) return div().py(12).text_size(TEXT.label).text_color(t.dim).child(copyable("Loading settings…", { size: TEXT.label, color: t.dim }));
    return owner.workspace;
}

  /** Under a row: the layer that holds the value, or where it is inherited from. */
export function provenance(owner, t, { id, resolved, setWord, remote, onReset }) {
    const own = Boolean(resolved?.own);
    const source = SOURCE_WORD[resolved?.source ?? "default"] ?? "Everywhere";
    if (!own) return div().text_size(TEXT.label).text_color(t.dim).child(copyable(`Inherited from ${source}`, { size: TEXT.label, color: t.dim }));
    if (remote) return div().text_size(TEXT.label).text_color(t.dim).child(copyable(setWord, { size: TEXT.label, color: t.dim }));
    return h_flex().gap(4).items_center().text_size(TEXT.label).text_color(t.dim)
      .child(copyable(`${setWord} ·`, { size: TEXT.label, color: t.dim }))
      .child(link(`${id}-reset`, "Reset", (_e, cx) => onReset(cx)));
}

  /** A stepper: −, the value in force, +. One step at a time, never outside its range. */
export function stepper(owner, t, { id, value, min = 1, max = null, step = 1, show = String, remote = false, onChange }) {
    const current = Number.isFinite(Number(value)) ? Number(value) : min;
    const clamp = (next) => Math.min(max ?? Infinity, Math.max(min, next));
    return h_flex().h(H.sm).gap(4).items_center()
      .child(button(`${id}-dec`, "−", { kind: "secondary", disabled: remote || current <= min,
        onClick: (_e, cx) => onChange(clamp(current - step), cx) }))
      .child(div().min_w(40).flex().justify_center().text_size(TEXT.body).text_color(t.foreground).child(copyable(show(current), { size: TEXT.body, color: t.foreground })))
      .child(button(`${id}-inc`, "+", { kind: "secondary", disabled: remote || current >= (max ?? Infinity),
        onClick: (_e, cx) => onChange(clamp(current + step), cx) }));
}

  /** The Machines page: these rows are the same for every Space and every machine, so there is
   * nothing to pick. */
export function machinesSection(owner, t) {
    try {
      return owner.machinesBody(t);
    } catch (error) {
      // A page that cannot be drawn says so here instead of leaving the window blank, and leaves
      // the reason in the log.
      const message = String(error?.message ?? error);
      return v_flex().py(12).gap(6)
        .child(div().text_size(TEXT.body).text_color(t.ansi1).child(copyable("The Machines page could not be drawn.", { size: TEXT.body, color: t.ansi1 })))
        .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(message, { size: TEXT.label, color: t.dim })));
    }
}

export function machinesBody(owner, t) {
    const remote = Boolean(owner.machines?.pushed_from);
    return v_flex()
      .child(div().pt(4).pb(10).text_size(TEXT.label).line_height("17px").text_color(t.dim).child(copyable("The same for every space.", { size: TEXT.label, color: t.dim })))
      .child(pageHeading("Machines"))
      .child(div().pb(8).text_size(TEXT.label).line_height("17px").text_color(t.dim).child(copyable("When new tasks wait, on every machine", { size: TEXT.label, color: t.dim })))
      .when(remote, (el) => el.child(div().pb(8).text_size(TEXT.label).line_height("17px").text_color(t.dim)
        .child(copyable(`${owner.machines.pushed_from} holds this machine's settings file: change them where that machine's window is.`, { size: TEXT.label, color: t.dim }))))
      .child(owner.machineBody(t, remote));
}

  /** The five machine rows, then what this computer reports about itself. */
export function machineBody(owner, t, remote) {
    if (owner.machinesError) {
      return div().py(12).text_size(TEXT.label).text_color(t.ansi1).child(owner.machinesError);
    }
    const view = owner.machines;
    if (!view) return div().py(12).text_size(TEXT.label).text_color(t.dim).child(copyable("Loading settings…", { size: TEXT.label, color: t.dim }));
    const limits = view.limits ?? {};
    const setWord = "Set for Everywhere";
    return v_flex()
      .child(v_flex().children(MACHINE_ROWS.map(([key, label, about, kind, min, max, step]) => {
        const resolved = limits[key] ?? { value: null, source: "default", own: false };
        return settingRow(label, about, owner.machineControl(t, { key, kind, resolved, min, max, step, remote }),
          owner.provenance(t, {
            id: `ws-machine-${key}`, resolved, setWord, remote,
            onReset: (cx) => owner.writeMachineSetting({ key, value: null }, cx),
          }));
      })))
      .child(owner.healthBlock(t, view.health));
}

  /** One machine row's control. A share of the cores is shown as a percentage and written back as a share. */
export function machineControl(owner, t, { key, kind, resolved, min, max, step, remote }) {
    const id = `ws-machine-${key}`;
    const value = resolved?.value;
    if (kind === "toggle") {
      return toggleSwitch(id, value !== false,
        (on, _e, cx) => owner.writeMachineSetting({ key, value: on }, cx), { disabled: remote });
    }
    if (kind === "load") {
      return owner.stepper(t, {
        id, value, min, max, step, remote,
        show: (current) => `${Math.round(current * 100)}%`,
        onChange: (next, cx) => owner.writeMachineSetting({ key, value: next / 100 }, cx),
      });
    }
    if (kind === "gb") {
      return owner.stepper(t, {
        id, value, min, max, step, remote,
        show: (current) => (current === 0 ? "Off" : `${current} GB`),
        onChange: (next, cx) => owner.writeMachineSetting({ key, value: next }, cx),
      });
    }
    return owner.stepper(t, {
      id, value, min, max, step, remote,
      show: (current) => `${current}%`,
      onChange: (next, cx) => owner.writeMachineSetting({ key, value: next }, cx),
    });
}

  /** What this computer reports about itself: three meters, or a plain line when it reports nothing. */
export function healthBlock(owner, t, health) {
    const head = v_flex().pt(18)
      .child(pageHeading("This computer"))
      .child(h_flex().w_full().py(10).items_center().justify_between()
        .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable("Health", { size: TEXT.body, color: t.foreground })))
        .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("Read just now", { size: TEXT.label, color: t.dim }))));
    if (!health) {
      return v_flex().child(head)
        .child(div().pb(10).text_size(TEXT.label).text_color(t.dim).child(copyable("Health unavailable", { size: TEXT.label, color: t.dim })));
    }
    const gb = (bytes) => (Number(bytes) / 1024 ** 3).toFixed(1);
    const disks = Array.isArray(health.disks) ? health.disks : [];
    const disk = disks.find((item) => item.path === "home") ?? disks[0] ?? null;
    const meter = (label, pct, detail) => v_flex().w_full().gap(6).py(10).border_b(1).border_color(t.border)
      .child(h_flex().w_full().items_center().gap(16)
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(label, { size: TEXT.body, color: t.foreground })))
        .child(div().flex_1().h(6).rounded(3).bg(t.raised)
          .child(div().h_full().rounded(3).bg(t.accent).w(`${Math.min(100, Math.max(0, Number(pct) || 0))}%`)))
        .child(div().w(56).flex_none().text_right().text_size(TEXT.body).text_color(t.foreground).child(copyable(`${pct}%`, { size: TEXT.body, color: t.foreground }))))
      .child(div().pl(136).text_size(TEXT.label).text_color(t.dim).child(copyable(detail, { size: TEXT.label, color: t.dim })));
    return v_flex().child(head)
      .child(meter("CPU", health.cpu, `Load ${health.load} on ${health.cores} cores`))
      .child(meter("Memory", health.memory, `${gb(health.mem_used)} of ${gb(health.mem_total)} GB`))
      .child(meter("Disk", health.disk, disk ? `home ${disk.pct}% · ${disk.free_gb} GB free` : "—"));
}
