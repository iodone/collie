// The collaboration pages of the settings window: drawing only. Every function takes the view
// it draws for, so the state and the writes stay in main.js.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { TEXT, RADIUS, H, copyable, menuRow, pageHeading, segmented, settingRow } from "../lib/ui.js";
import { EFFORTS, AGENTS } from "./data.js";

export function roleSummary(owner, t, id) {
    const text = id === "assistant" ? {
      purpose: "负责看消息、判断下一步，并把要做的事交给执行的人。",
      duties: ["看外部消息或你的话", "判断是新建事情、继续已有事情，还是先问你", "把要做的事交给负责执行的人", "需要你决定时向你确认"],
      not: ["不直接写代码", "不审查、不验证", "不替你接受结果"],
    } : id === "driver" ? {
      purpose: "负责把一件任务做完，并按需要找其他人帮忙。",
      duties: ["读懂任务说明和工作方式", "自己完成，或找适合的人协作", "把结果整理好交回来"],
      not: ["不修改系统规则", "不替你做最终决定", "不跨项目协调"],
    } : null;
    if (!text) return v_flex();
    const list = (items) => v_flex().gap(3).children(items.map((item) => h_flex().gap(6).items_start()
      .child(div().w(8).flex_none().text_size(TEXT.label).text_color(t.dim).child(copyable("•", { size: TEXT.label, color: t.dim })))
      .child(div().flex_1().text_size(TEXT.label).line_height("17px").text_color(t.muted).child(item))));
    return v_flex().pb(12).gap(6)
      .child(div().text_size(TEXT.label).line_height("17px").text_color(t.muted).child(copyable(text.purpose, { size: TEXT.label, color: t.muted })))
      .child(v_flex().gap(3).child(div().text_size(TEXT.label).font_medium().text_color(t.foreground).child(copyable("它负责", { size: TEXT.label, color: t.foreground })))
        .child(list(text.duties)))
      .child(v_flex().gap(3).child(div().text_size(TEXT.label).font_medium().text_color(t.foreground).child(copyable("它不负责", { size: TEXT.label, color: t.foreground })))
        .child(list(text.not)));
}

export function modelControl(owner, t, role, coord) {
    if (owner.modelError) return div().text_size(TEXT.label).text_color(t.ansi1).child(owner.modelError);
    if (!coord) return div().text_size(TEXT.label).text_color(t.dim).child(copyable("Loading agents…", { size: TEXT.label, color: t.dim }));
    const agent = coord.sel.agent;
    const menu = coord.data.menus[agent] ?? { models: [] };
    const current = coord.sel.model && menu.models.find((item) => item.id === coord.sel.model);
    const open = owner.modelMenu === role;
    return v_flex().gap(6)
      .child(h_flex().id(`model-${role}`).h(H.sm).px(8).gap(6).items_center().rounded(RADIUS.control)
        .border_1().border_color(t.input).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((e, cx) => {
          cx.stop_propagation();
          owner.modelMenu = open ? null : role;
          cx.notify();
        })
        .child(div().min_w(110).max_w(220).truncate().text_size(TEXT.label).text_color(current ? t.foreground : t.dim)
          .child(copyable(current?.name ?? coord.sel.model ?? "CLI default", { size: TEXT.label, color: current ? t.foreground : t.dim })))
        .child(svg("mods/collie-chrome/chevron-down.svg").size(12).text_color(t.dim)))
      .when(open, (el) => el.child(v_flex().w_full().p(4).rounded(RADIUS.card)
        .border_1().border_color(t.border).bg(t.popover)
        .when(!menu.models.length, (x) => x.child(div().px(8).py(6).text_size(TEXT.label).text_color(t.dim).child(copyable("No models.", { size: TEXT.label, color: t.dim }))))
        .children(menu.models.map((item) => menuRow(`model-${role}-${item.id}`, item.name, {
          check: item.id === coord.sel.model,
          onClick: (_e, cx) => {
            coord.sel = { ...coord.sel, model: item.id };
            owner.modelMenu = null;
            cx.notify();
          },
        })))));
}

export function assistant(owner, t) {
    const current = owner.assistantRunner.value ?? {};
    const coord = owner.assistantCoord;
    const agentKey = coord?.sel.agent ?? current.cli ?? "claude";
    const efforts = EFFORTS[agentKey] ?? EFFORTS.claude;
    // Claude's Assistant keeps its original three modes; the other CLIs offer their own.
    const fallback = {
      claude: [["auto", "Auto"], ["manual", "Ask"], ["acceptEdits", "Accept edits"]],
      codex: [["read-only", "Read only"], ["auto", "Auto"], ["full", "Full access"]],
      omp: [["manual", "Ask"], ["auto", "Auto"], ["full", "Full access"]],
      pi: [],
    }[agentKey] ?? [];
    const menuPerms = coord?.data?.menus?.[agentKey]?.perms;
    const perms = agentKey === "claude" ? fallback
      : menuPerms?.length ? menuPerms.map((perm) => [perm.id, perm.label])
      : fallback;
    return v_flex()
      .child(pageHeading("Assistant", "系统固定，不能改；这里只调整它怎么运行。"))
      .child(owner.roleSummary(t, "assistant"))
      .child(settingRow("工具", "运行 Assistant 时使用的工具。",
        segmented("assistant-agent", AGENTS, coord?.sel.agent ?? current.cli ?? "claude", (cli, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, agent: cli };
          owner.modelMenu = null;
          owner.saveAssistant({ cli }, cx);
        })))
      .child(settingRow("模型", "使用工具默认模型，或指定一个模型。",
        owner.modelControl(t, "assistant", coord)))
      .child(settingRow("思考强度", "每次判断时投入多少思考。",
        segmented("assistant-effort", efforts, coord?.sel.effort ?? current.effort ?? "high", (effort, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, effort };
          owner.saveAssistant({ effort }, cx);
        }, { size: "lg" })))
      .when(perms.length > 0, (el) => el.child(settingRow("权限", "Assistant 默认可以做什么。",
        segmented("assistant-perm", perms, coord?.sel.perm ?? current.perm ?? perms[0]?.[0],
          (perm, _e, cx) => {
            if (coord) coord.sel = { ...coord.sel, perm };
            owner.saveAssistant({ perm }, cx);
          }))));
}

export function runnerRows(owner, t, role) {
    const current = owner.everywhereRole(role);
    const coord = owner.roleCoord(role);
    const agentKey = coord?.sel.agent ?? current.agent ?? "claude";
    const efforts = EFFORTS[agentKey] ?? EFFORTS.claude;
    return v_flex()
      .child(settingRow("工具", "执行这个角色时使用的工具。",
        segmented(`${role}-agent`, AGENTS, coord?.sel.agent ?? current.agent ?? "claude", (agent, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, agent };
          owner.modelMenu = null;
          owner.saveRole(role, { agent }, cx);
        })))
      .child(settingRow("模型", "使用工具默认模型，或指定一个模型。",
        owner.modelControl(t, role, coord)))
      .child(settingRow("思考强度", "执行这个角色时投入多少思考。",
        segmented(`${role}-effort`, efforts, coord?.sel.effort ?? current.effort ?? "high", (effort, _e, cx) => {
          if (coord) coord.sel = { ...coord.sel, effort };
          owner.saveRole(role, { effort }, cx);
        }, { size: "lg" })));
}

export function driver(owner, t) {
    return v_flex()
      .child(pageHeading("Driver", "系统固定，不能改；这里只调整它怎么运行。"))
      .child(owner.roleSummary(t, "driver"))
      .child(owner.runnerRows(t, "driver"));
}
