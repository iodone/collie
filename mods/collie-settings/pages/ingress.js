import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, Editor } from "gpui-base";
import { exec, spaces } from "herdr";
import { TEXT, RADIUS, H, button, copyable, field, iconButton, pageHeading, sectionLabel, segmented, settingRow } from "../lib/ui.js";
// The ingress pages of the settings window: drawing only. Every function takes the view
// it draws for, so the state and the writes stay in main.js.

const KINDS = [["merge_request", "Merge request"], ["issue", "Issue"]];
const STATES = [["opened", "opened"], ["closed", "closed"], ["all", "all"]];

/** A row of choices, the picked ones raised: the service's own whitelist, not a text field. */
function chips(t, id, options, values, onChange) {
  return h_flex().gap(6).children(options.map(([value, label]) => {
    const active = values.includes(value);
    return h_flex().id(`${id}-${value}`).h(H.sm).px(8).items_center().rounded(RADIUS.control).cursor_pointer()
      .text_size(TEXT.label)
      .when(active, (el) => el.bg(t.selected ?? t.raised).text_color(t.foreground))
      .when(!active, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        const next = active ? values.filter((item) => item !== value) : [...values, value];
        if (next.length) onChange(next, cx);
        cx.notify();
      })
      .child(copyable(label, { size: TEXT.label, color: active ? t.foreground : t.muted }));
  }));
}

export function appRow(owner, t, name, app, record = null) {
    const key = owner.appKeys[name] ?? null;
    const counts = record?.counts ?? {};
    const rest = record
      ? `last event ${record.last_event_at ?? "never"} · accepted ${counts.accepted ?? 0} · duplicate ${counts.duplicate ?? 0} · refused ${counts.refused ?? 0}`
      : null;
    return h_flex().w_full().gap(8).py(8).border_b(1).border_color(t.border).items_center()
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(name, { size: TEXT.body, color: t.foreground })))
        .child(h_flex().gap(6).items_center()
          .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("sk-************", { color: t.dim, mono: true })))
          .child(owner.appKeyAction(t, name, key))
          .when(Boolean(rest), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).truncate().child(copyable(rest, { color: t.dim })))))
        .when(Boolean(record?.last_error), (el) => el.child(div().text_size(TEXT.label).text_color(t.ansi1).child(copyable(`error: ${record.last_error}`, { color: t.ansi1 })))))
      .child(iconButton(`app-remove-${name}`, "mods/collie-chrome/x.svg", (cx) => owner.removeApp(name, cx)));
}

export function spaceOfRepo(owner, source, repo) {
    return source.space_map?.[repo] || source.space || null;
}

export function routedRepos(owner, source, spaceId) {
    return (source.repos ?? []).filter((repo) => owner.spaceOfRepo(source, repo) === spaceId);
}

export function unmappedRepos(owner, sources) {
    const out = [];
    for (const [, source] of sources) {
      for (const repo of source.repos ?? []) if (!owner.spaceOfRepo(source, repo) && !out.includes(repo)) out.push(repo);
    }
    return out;
}

  /** What a person has to do outside Collie before a connection can read anything. */
export function connectionGuide(owner, t) {
    return v_flex().w_full().gap(6).py(10)
      .child(div().text_size(TEXT.body).text_color(t.foreground).child(copyable("How to connect a GitLab instance", { size: TEXT.body, color: t.foreground })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("1. In GitLab, create a read-only token with the read_api scope.", { size: TEXT.label, color: t.dim })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("2. Put it in Collie's vault: collie secret set <name>. The page shows names, never values; collie secret list shows what exists.", { size: TEXT.label, color: t.dim })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("3. Add the connection below (API base URL + that name), then a source (repositories, kinds, interval, Space mapping) and press Poll now.", { size: TEXT.label, color: t.dim })));
}

export function spaceHint(owner, ) {
    const ids = (spaces() ?? []).map((space) => space.id).filter(Boolean);
    return ids.length ? `known Spaces: ${ids.join(", ")}` : null;
}

export function connectionCard(owner, t, name, connection, check = null) {
    const inputs = owner.connectionInputs[name];
    const github = (connection.provider ?? "gitlab") === "github";
    const scope = github ? "repo(只读)" : "read_api";
    const badge = !check ? "… 检查中"
      : !check.vault ? "○ vault 里没有这个 token"
      : check.api?.ok ? `● ${check.api.who || "已连接"}`
      : `⚠ ${check.api?.error ?? "API 不通"}`;
    const draft = owner.tokenDraft[name];
    const bad = Boolean(check && !check.vault);
    return v_flex().w_full().py(10).border_b(1).border_color(t.border).gap(6)
      .child(h_flex().w_full().items_center().gap(10)
        .child(div().flex_1().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(name, { size: TEXT.body, color: t.foreground })))
        .child(div().text_size(TEXT.label).text_color(bad ? t.ansi1 : t.dim).child(copyable(badge, { size: TEXT.label, color: bad ? t.ansi1 : t.dim })))
        .child(iconButton(`connection-remove-${name}`, "mods/collie-chrome/x.svg", (cx) => owner.removeConnection(name, cx))))
      .when(Boolean(inputs), (el) => el
        .child(field("API base URL", inputs.apiBase, github ? "https://api.github.com" : "https://git.n.xiaomi.com/api/v4"))
        .child(field("Token 名(vault)", inputs.token, `需要 scope: ${scope}`))
        .child(h_flex().gap(8).items_center()
          .child(button(`connection-token-${name}`, "更换 token", { kind: "secondary", onClick: (_e, cx) => owner.openTokenDraft(name, cx) }))
          .when(owner.tokenOpen === name && Boolean(draft), (row) => row
            .child(div().w(260).child(Input.new(draft)))
            .child(button(`connection-token-save-${name}`, "保存", { kind: "primary", onClick: (_e, cx) => owner.setToken(name, cx) })))))
      .when(Boolean(owner.tokenError), (el) => el.child(div().text_size(TEXT.label).text_color(t.ansi1).child(copyable(owner.tokenError, { size: TEXT.label, color: t.ansi1 }))));
}

export function repoRow(owner, t, name, source, spaces, record = null, check = null) {
    const repo = (source.repos ?? [])[0] ?? name;
    const seen = record ?? owner.ingressState.activity?.sources?.[name] ?? null;
    const counts = seen?.counts ?? {};
    const status = seen
      ? `last poll ${seen.last_polled_at ?? "never"} · accepted ${counts.accepted ?? 0} · merged ${counts.merged ?? 0} · duplicate ${counts.duplicate ?? 0} · refused ${counts.refused ?? 0}`
      : "not polled yet";
    const badge = !check ? "… 检查中" : check.ok ? "✓ 存在" : `✗ ${check.error ?? "检查失败"}`;
    const bad = Boolean(check && !check.ok);
    const picked = spaces.find((space) => space.id === source.space) ?? null;
    const open = owner.repoSpaceOpen === name;
    const kinds = source.kinds?.length ? source.kinds : ["merge_request"];
    const states = source.states?.length ? source.states : ["opened"];
    return v_flex().w_full().py(10).border_b(1).border_color(t.border).gap(6)
      .child(h_flex().w_full().items_center().gap(10)
        .child(div().flex_1().min_w(0).truncate().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(repo, { size: TEXT.body, color: t.foreground })))
        .child(div().text_size(TEXT.label).text_color(bad ? t.ansi1 : t.dim).child(copyable(badge, { size: TEXT.label, color: bad ? t.ansi1 : t.dim })))
        .child(button(`ingress-poll-${name}`, "Poll now", { kind: "secondary", onClick: (_e, cx) => owner.pollNow(name, cx) }))
        .child(iconButton(`source-remove-${name}`, "mods/collie-chrome/x.svg", (cx) => owner.removeSource(name, cx))))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(status, { size: TEXT.label, color: t.dim })))
      .when(Boolean(seen?.last_error), (el) => el.child(div().text_size(TEXT.label).text_color(t.ansi1).child(copyable(`error: ${seen.last_error}`, { size: TEXT.label, color: t.ansi1 }))))
      .child(h_flex().gap(10).items_center()
        .child(div().w(96).text_size(TEXT.label).text_color(t.dim).child(copyable("Space", { size: TEXT.label, color: t.dim })))
        .child(owner.spaceControl(t, `repo-${name}`, picked, open, false, () => { owner.repoSpaceOpen = open ? null : name; })))
      .when(open, (el) => el.child(owner.spaceList(t, `repo-${name}`, spaces, picked, false, (id, cx) => {
        owner.repoSpaceOpen = null;
        owner.saveSource(name, { space: id ?? "" }, cx);
        cx.notify();
      })))
      .child(h_flex().gap(10).items_center()
        .child(div().w(96).text_size(TEXT.label).text_color(t.dim).child(copyable("事件", { size: TEXT.label, color: t.dim })))
        .child(chips(t, `kinds-${name}`, KINDS, kinds, (next, cx) => owner.saveSource(name, { kinds: next }, cx))))
      .child(h_flex().gap(10).items_center()
        .child(div().w(96).text_size(TEXT.label).text_color(t.dim).child(copyable("状态", { size: TEXT.label, color: t.dim })))
        .child(chips(t, `states-${name}`, STATES, states, (next, cx) => owner.saveSource(name, { states: next }, cx))));
}

export function exampleBox(owner, t, id, state, text, note) {
    if (state.value() !== text) state.set_value(text);
    return v_flex().gap(8)
      .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable("Example request", { size: TEXT.body, color: t.foreground })))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(note, { color: t.dim })))
      .child(div().relative().w_full().h(200).rounded(RADIUS.control).border_1().border_color(t.border).bg(t.raised).p(8)
        .child(Editor.new(state).w_full().h_full())
        .child(div().absolute().top(2).right(2).child(owner.copyAction(`${id}-copy`, text, { word: false }))));
}

  /** The Space a page filters by, and its id: the control in its row, the list under it, one rule below. */
export function scopeGroup(owner, t, prefix, list, picked, open, onToggle, onPick) {
    const copy = owner.copyAction(`${prefix}-space-copy`, picked?.id ?? "");
    return v_flex().gap(6).pb(8).border_b(1).border_color(t.border)
      .child(h_flex().w_full().gap(8).pt(10).items_center()
        .child(div().w(120).flex_none().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable("Applies to", { size: TEXT.body, color: t.foreground })))
        .child(owner.spaceControl(t, `${prefix}-scope`, picked, open, false, onToggle)))
      .when(open, (el) => el.child(owner.spaceList(t, `${prefix}-scope`, list, picked, false, onPick)))
      .child(h_flex().w_full().gap(16).py(4).items_center()
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable("Space id", { size: TEXT.body, color: t.foreground })))
          .child(div().text_size(TEXT.label).text_color(t.dim).truncate().child(copyable(picked?.folder ?? "no Space", { color: t.dim }))))
        .child(h_flex().gap(8).items_center()
          .child(div().font_family("JetBrains Mono").text_size(TEXT.id).text_color(t.foreground).child(copyable(picked?.id ?? "—", { size: TEXT.id, color: t.foreground, mono: true })))
          .when(Boolean(picked), (el) => el.child(copy))));
}

  /** The tabs and the code box, under one rule: what follows is an example, not more settings. */
export function exampleSection(owner, t, tabs, box) {
    return v_flex().mt(16).pt(16).border_t(1).border_color(t.border)
      .child(h_flex().gap(4).pb(8).children(tabs))
      .child(box);
}

  /** CLI and HTTP, the two ways an app sends an event: the same recipe, one tab each. */
export function examples(owner, t, app, listener, spaceId) {
    const key = app ? `${app.key_prefix ?? "collie_sk_"}…` : "<key>";
    const url = listener ? `http://${listener.host}:${listener.port}/v1/ingress` : "http://127.0.0.1:8787/v1/ingress";
    const envelope = `{"source":"im","event":"im.message","native_id":"om_1","subject":"…","space":"${spaceId}"}`;
    const text = owner.exampleTab === "http"
      ? [`export COLLIE_INGRESS_KEY=${key}`, `curl -X POST ${url} -H "Authorization: Bearer $COLLIE_INGRESS_KEY" -H 'content-type: application/json' --data @event.json`, ``, `# event.json`, envelope].join("\n")
      : [`export COLLIE_INGRESS_KEY=${key}`, `collie intake event --file event.json --token-env COLLIE_INGRESS_KEY`, ``, `# event.json`, envelope].join("\n");
    return owner.exampleSection(t, [
      owner.editorTab(t, "cli", "CLI", owner.exampleTab === "cli", null, { prefix: "example-tab", onPick: (id, c) => { owner.exampleTab = id; c.notify(); } }),
      owner.editorTab(t, "http", "HTTP", owner.exampleTab === "http", null, { prefix: "example-tab", onPick: (id, c) => { owner.exampleTab = id; c.notify(); } }),
    ], owner.exampleBox(t, "push-example", owner.exampleState, text,
        app ? "按这个 app 的 key 前缀与这个 Space 填好。" : "还没有 app:这是模板,创建后会把 key 前缀与 Space 填进来。"));
}

  /** Pull's example: the request the service will make for this Space's first source, and the Event it becomes. */
export function pullExamples(owner, t, source, connection, spaceId) {
    const base = String(connection?.api_base_url ?? "https://<host>/api/v4").replace(/\/+$/, "");
    const repo = source?.repos?.[0] ?? "<group/project>";
    const kind = source?.kinds?.[0] ?? "merge_request";
    const path = kind === "issue" ? "issues" : "merge_requests";
    const state = source?.states?.[0] ?? "opened";
    const every = /^(\d+)(ms|s|m|h)$/.exec(String(source?.every ?? "60s").trim());
    const unit = { ms: 1, s: 1000, m: 60000, h: 3600000 }[every?.[2] ?? "s"] ?? 1000;
    const lookback = Math.max(Number(every?.[1] ?? 60) * unit * 2, 300000);
    const since = new Date(Date.now() - lookback).toISOString();
    const url = `${base}/projects/${encodeURIComponent(repo)}/${path}?state=${state}&updated_after=${encodeURIComponent(since)}&order_by=updated_at&sort=desc&per_page=50`;
    const credential = connection?.token_ref ? `<vault: ${connection.token_ref}>`
      : connection?.token_env ? `<env: ${connection.token_env}>` : "<token>";
    const request = [`GET ${url}`, `PRIVATE-TOKEN: ${credential}`, `Accept: application/json`].join("\n");
    const objectKind = kind === "issue" ? "issue" : "mr";
    const objectId = kind === "issue" ? `${repo}#<iid>` : `${repo}!<iid>`;
    const event = [
      `{`,
      `  "id": "ev_<sha256>",`,
      `  "source": "gitlab",`,
      `  "key": "${objectId}@<updated_at>",`,
      `  "type": "${kind}.updated",`,
      `  "object": { "kind": "${objectKind}", "id": "${objectId}", "url": "<web_url>" },`,
      `  "revision": { "kind": "updated_at", "value": "<updated_at>" },`,
      `  "repo": { "path": "${repo}", "name": "${repo.split("/").pop()}", "url": "<origin>/${repo}.git" },`,
      `  "space_candidates": ["${spaceId}"]`,
      `}`,
    ].join("\n");
    const text = owner.pullExampleTab === "event" ? event : request;
    return owner.exampleSection(t, [
      owner.editorTab(t, "request", "Request", owner.pullExampleTab === "request", null, { prefix: "pull-example-tab", onPick: (id, c) => { owner.pullExampleTab = id; c.notify(); } }),
      owner.editorTab(t, "event", "Event", owner.pullExampleTab === "event", null, { prefix: "pull-example-tab", onPick: (id, c) => { owner.pullExampleTab = id; c.notify(); } }),
    ], owner.exampleBox(t, "pull-example", owner.pullExampleState, text,
        source ? "这是 service 下一轮真会发的请求(窗口 = 两倍间隔,不低于五分钟);Event 是它读回来后落进这个 Space 的样子。"
          : "这个 Space 还没有 source:这是模板,加了 source 后会填进真实仓库、连接与 Space。"));
}

  /** Pull: what Collie reads, grouped by the Space it reads into. */
export function pullPage(owner, t) {
    const list = owner.liveSpaces();
    const picked = list.find((space) => space.id === owner.pullSpace) ?? list[0] ?? null;
    if (picked && owner.pullSpace !== picked.id) owner.pullSpace = picked.id;
    const saved = owner.ingressState.poll?.every;
    if (saved && !owner.pollEvery.content().text) owner.pollEvery.set_value(saved);
    const provider = owner.pullProvider;
    const checks = owner.ingressState.checks ?? { connections: {}, repos: {} };
    const connections = Object.entries(owner.ingressState.connections ?? {})
      .filter(([, connection]) => (connection.provider ?? "gitlab") === provider);
    const mine = new Set(connections.map(([name]) => name));
    const sources = Object.entries(owner.ingressState.sources ?? {})
      .filter(([, source]) => mine.has(source.connection ?? "") && owner.routedRepos(source, picked?.id).length);
    const activity = owner.ingressState.activity?.sources ?? {};
    const label = provider === "github" ? "GitHub" : "GitLab";
    return v_flex()
      .child(pageHeading("Pull", "Collie 主动读外部系统;它们不向 Collie 推送。"))
      .child(h_flex().pb(10).gap(8).items_center()
        .child(segmented("pull-provider", [["gitlab", "GitLab"], ["github", "GitHub"]], provider, (value, _e, cx) => {
          owner.pullProvider = value;
          owner.repoSpaceOpen = null;
          cx.notify();
        })))
      .child(owner.scopeGroup(t, "pull", list, picked, owner.pullScopeOpen,
        () => { owner.pullScopeOpen = !owner.pullScopeOpen; },
        (id, cx) => { owner.pullSpace = id; owner.pullScopeOpen = false; cx.notify(); }))
      .child(sectionLabel("Connection", `${label} 的端点和只读 token`))
      .when(!connections.length, (el) => el.child(div().py(8).text_size(TEXT.label).text_color(t.dim)
        .child(copyable(`还没有 ${label} 连接:起个名字,再填端点和 token 名。`, { size: TEXT.label, color: t.dim }))))
      .children(connections.map(([name, connection]) => owner.connectionCard(t, name, connection, checks.connections?.[name] ?? null)))
      .child(h_flex().pt(8).gap(8).items_center()
        .child(div().w(180).child(Input.new(owner.newConnection)))
        .child(button("ingress-add-connection", "New", { kind: "secondary", onClick: (_e, cx) => owner.addConnection(cx) })))
      .child(sectionLabel("Repositories", "一行一个仓库:属于哪个 Space,读什么事件"))
      .when(!sources.length, (el) => el.child(div().py(8).text_size(TEXT.label).text_color(t.dim)
        .child(copyable("这个 Space 还没有 source。", { size: TEXT.label, color: t.dim }))))
      .children(sources.map(([name, source]) => repoRow(owner, t, name, source, list, activity[name] ?? null, checks.repos?.[name] ?? null)))
      .child(h_flex().pt(8).gap(8).items_center()
        .child(div().w(240).child(Input.new(owner.newSource)))
        .child(button("ingress-add-source", "添加仓库", { kind: "secondary", onClick: (_e, cx) => owner.addRepo(cx) })))
      .when(Boolean(owner.sourceError), (el) => el.child(div().pt(4).text_size(TEXT.label).text_color(t.ansi1)
        .child(copyable(owner.sourceError, { size: TEXT.label, color: t.ansi1 }))))
      .child(settingRow("拉取间隔", "所有仓库共用;读窗口 = 两个间隔,最少五分钟。",
        h_flex().gap(8).items_center()
          .child(div().w(120).child(Input.new(owner.pollEvery)))
          .child(button("ingress-poll-every", "Apply", { kind: "secondary", onClick: (_e, cx) => {
            owner.saveIngress({ every: owner.pollEvery.content().text.trim() || "60s" }, cx);
          } }))))
      .child(owner.pullExamples(t, sources[0]?.[1] ?? null,
        connections.find(([name]) => name === sources[0]?.[1]?.connection)?.[1] ?? null, picked?.id ?? "<space>"));
}

export function pushPage(owner, t) {
    const list = owner.liveSpaces();
    const picked = list.find((space) => space.id === owner.pushSpace) ?? list[0] ?? null;
    if (picked && owner.pushSpace !== picked.id) owner.pushSpace = picked.id;
    const apps = Object.entries(owner.ingressState.apps ?? {}).filter(([, app]) => app.space === picked?.id);
    const activity = owner.ingressState.activity?.clients ?? {};
    const listener = owner.ingressState.listener ?? null;
    const legacy = owner.ingressState.legacy_clients ?? [];
    return v_flex()
      .child(pageHeading("Push", "任何 POST /v1/ingress 都要带 app key;没有 key 一律 401。"))
      .child(owner.scopeGroup(t, "push", list, picked, owner.pushScopeOpen,
        () => { owner.pushScopeOpen = !owner.pushScopeOpen; },
        (id, cx) => { owner.pushSpace = id; owner.pushScopeOpen = false; cx.notify(); }))
      .when(Boolean(legacy.length), (el) => el.child(div().py(8).text_size(TEXT.label).text_color(t.dim)
        .child(copyable(`Legacy clients: ${legacy.join(", ")} — 旧 token 已无法校验,用 app 重建后删掉 sources.json 里的 clients 段。`, { color: t.dim }))))
      .child(sectionLabel("Apps"))
      .when(!apps.length, (el) => el.child(div().py(8).text_size(TEXT.label).text_color(t.dim).child(copyable("这个 Space 还没有 app。", { color: t.dim }))))
      .children(apps.map(([name, app]) => owner.appRow(t, name, app, activity[name] ?? null)))
      .child(h_flex().w_full().gap(8).py(8).items_center()
        .child(div().w(200).flex_none().child(Input.new(owner.newApp).w_full().text_size(TEXT.label)))
        .child(div().flex_1())
        .child(iconButton("ingress-add-app", "mods/collie-chrome/plus.svg", (cx) => owner.createApp(cx))))
      .when(Boolean(owner.appError), (el) => el.child(div().pb(6).text_size(TEXT.label).text_color(t.ansi1).child(copyable(`error: ${owner.appError}`, { color: t.ansi1 }))))
      .child(owner.examples(t, apps[0]?.[1] ?? null, listener, picked?.id ?? "<space>"));
}
