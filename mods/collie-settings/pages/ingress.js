import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, Editor } from "gpui-base";
import { exec, spaces } from "herdr";
import { TEXT, RADIUS, H, button, copyable, field, iconButton, menuRow, pageHeading, sectionLabel, segmented, settingRow } from "../lib/ui.js";
import { spaceControl } from "./workspace.js";


/** A timestamp in the machine's timezone: 12/08/2026, 08:33:43 PM. */
export function when(iso) {
  if (!iso) return "never";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return String(iso);
  return at.toLocaleString("en-US", {
    month: "2-digit", day: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true,
  });
}

export function appRow(owner, t, name, app, record = null) {
    const key = owner.appKeys[name] ?? null;
    const counts = record?.counts ?? {};
    const rest = record
      ? `last event ${when(record.last_event_at)} · accepted ${counts.accepted ?? 0} · duplicate ${counts.duplicate ?? 0} · dismissed ${counts.dismissed ?? 0} · refused ${counts.refused ?? 0}`
      : null;
    // An app files into exactly one Space: the row says which, so a key is never a guess.
    const space = owner.liveSpaces().find((item) => item.id === app.space) ?? null;
    const into = app.space ? `→ ${space?.name ?? app.space}` : "→ 没有 Space";
    return h_flex().w_full().gap(8).py(8).border_b(1).border_color(t.border).items_center()
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(name, { size: TEXT.body, color: t.foreground })))
        .child(h_flex().gap(6).items_center()
          .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("sk-************", { color: t.dim, mono: true })))
          .child(owner.appKeyAction(t, name, key))
          .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(into, { color: t.dim })))
          .when(Boolean(rest), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).truncate().child(copyable(rest, { color: t.dim })))))
        .when(Boolean(record?.last_error), (el) => el.child(div().text_size(TEXT.label).text_color(t.ansi1).child(copyable(`error: ${record.last_error}`, { color: t.ansi1, select: true })))))
      .child(iconButton(`app-remove-${name}`, "mods/collie-chrome/x.svg", (cx) => owner.removeApp(name, cx)));
}

export function spaceOfRepo(owner, source, repo) {
    const map = source.space_map ?? {};
    // A mapping this repository names itself is its own answer, even an empty one (refused at the
    // poll); only a repository that names none rides the source's Space.
    if (Object.prototype.hasOwnProperty.call(map, repo)) return map[repo] || null;
    return source.space || null;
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
    // Save, then ask the provider who we are. Anything else is unconnected.
    const configured = Boolean(connection.token_ref);
    const identified = Boolean(check?.api?.ok && check.api.who);
    const badge = !configured || !check?.api?.ok ? "未连接"
      : identified ? `● ${check.api.who}`
      : "● 已连接,但没有用户名";
    // The reason a connection is not there, in red, right after the word.
    const reason = !configured ? "还没有保存 token"
      : check?.api?.ok ? ""
      : check?.api?.error ?? (check?.vault === false ? `vault 里没有 ${connection.token_ref}` : "API 不通");
    const bad = !identified;
    return v_flex().w_full().py(10).border_b(1).border_color(t.border).gap(6)
      .child(h_flex().w_full().items_center().gap(10)
        .child(div().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(connection.provider ?? "gitlab", { size: TEXT.body, color: t.foreground })))
        .child(div().text_size(TEXT.id).text_color(bad ? t.ansi1 : t.dim).child(copyable(badge, { size: TEXT.id, color: bad ? t.ansi1 : t.dim })))
        .when(Boolean(reason), (el) => el.child(div().text_size(TEXT.id).text_color(t.ansi1).child(copyable(reason, { size: TEXT.id, color: t.ansi1 }))))
        .child(div().flex_1())
        .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(owner.dirty.size ? "unsaved" : "", { size: TEXT.label, color: t.dim })))
        .child(button(`connection-save-${name}`, "Save", { kind: "primary", disabled: !owner.dirty.size, onClick: (_e, cx) => owner.saveConnectionFields(name, cx) })))
      .when(Boolean(inputs), (el) => el
        .child(field("API base URL", inputs.apiBase))
        .child(field("Token", inputs.token, github
          ? "github.com/settings/tokens · 只读:Contents / Pull requests / Issues"
          : "GitLab → User settings → Access tokens · 只勾 read_api(只读)"))
        .child(field("拉取间隔", owner.pollEvery)))      }

export function repoRow(owner, t, name, source, spaces, record = null, check = null) {
    const repo = (source.repos ?? [])[0] ?? name;
    const seen = record ?? owner.ingressState.activity?.sources?.[name] ?? null;
    const counts = seen?.counts ?? {};
    const failures = Number(seen?.consecutive_failures ?? 0);
    const health = failures > 0 ? ` · failing ${failures}× since ${when(seen?.first_failure_at)}` : "";
    const pausedNote = source.paused ? " · paused" : "";
    // A disabled source never polls, so its backfill is not pending.
    const sinceNote = !source.since || source.enabled === false ? ""
      : seen?.since_applied === source.since ? " · backfilled" : " · backfill pending";
    const warnings = [...new Set([
      ...(Array.isArray(seen?.since_warnings) ? seen.since_warnings : []),
      ...(Array.isArray(seen?.last_warnings) ? seen.last_warnings : []),
    ])];
    const status = `${seen?.last_polled_at
      ? `last poll ${when(seen.last_polled_at)} · accepted ${counts.accepted ?? 0} · merged ${counts.merged ?? 0} · duplicate ${counts.duplicate ?? 0} · dismissed ${counts.dismissed ?? 0} · refused ${counts.refused ?? 0}`
      : "not polled yet"}${sinceNote}${health}${pausedNote}`;
    // The badge says a repository is there. An error is said once, in the line under the poll.
    const badge = !check ? "… 检查中" : check.ok ? "✓ 存在" : "";
    // The request URL says nothing a person needs: 401 Unauthorized is the whole cause.
    const cause = [...new Set((seen?.last_error ?? "")
      .split("; ")
      .map((line) => line.replace(/^\S+ \S+: /, "").replace(/\s+for\s+\S+$/, "").trim())
      .filter(Boolean))].join(" · ");
    // Where this row's repository goes, by the same rule the poll resolves it with. A repository
    // that resolves to nothing is refused at the poll, so an unbound row says so.
    const routedId = owner.spaceOfRepo(source, repo);
    const routed = spaces.find((space) => space.id === routedId) ?? null;
    const open = owner.repoSpaceOpen === name;
    const inputs = owner.sourceInputs?.[name] ?? null;
    const kinds = source.kinds?.length ? source.kinds : ["merge_request"];
    const states = source.states?.length ? source.states : ["opened"];
    const map = source.space_map ?? {};
    const others = [
      ...Object.entries(map).filter(([repoName]) => repoName !== repo).map(([repoName, id]) => `${repoName} → ${id || "没有 Space"}`),
      ...(source.repos ?? []).filter((repoName) => repoName !== repo && !Object.prototype.hasOwnProperty.call(map, repoName))
        .map((repoName) => `${repoName} → ${source.space || "没有 Space"}（跟随默认）`),
    ];
    // A pick writes this repository's own mapping and nothing else: the source's Space stays what
    // the other repositories ride, so a pick for one repository never moves another.
    const pick = (spaceId, cx) => {
      owner.repoSpaceOpen = null;
      owner.saveSource(name, { space_map: { ...map, [repo]: spaceId ?? "" } }, cx);
    };
    return v_flex().w_full().py(10).border_b(1).border_color(t.border).gap(6)
      .child(h_flex().w_full().items_center().gap(10)
        .child(div().flex_1().min_w(0).truncate().text_size(TEXT.body).font_medium().text_color(t.foreground).child(copyable(repo, { size: TEXT.body, color: t.foreground })))
        .child(div().text_size(TEXT.id).text_color(t.dim).child(copyable(badge, { size: TEXT.id, color: t.dim })))
        .child(button(`ingress-pause-${name}`, source.paused ? "Resume" : "Pause", {
          kind: "secondary",
          onClick: (_e, cx) => owner.togglePause(name, cx) }))
        .child(button(`ingress-poll-${name}`, owner.polling === name ? "拉取中…" : "Poll now", {
          kind: "secondary", disabled: owner.polling === name,
          onClick: (_e, cx) => owner.pollNow(name, cx) }))
        .child(iconButton(`source-remove-${name}`, "mods/collie-chrome/x.svg", (cx) => owner.removeSource(name, cx))))
      // The Space this repository's events go to, and the picker that changes it.
      .child(h_flex().w_full().items_center().gap(8)
        .child(div().w(56).flex_none().text_size(TEXT.label).text_color(t.dim).child(copyable("Space", { color: t.dim })))
        .child(spaceControl(owner, t, `ingress-${name}`, routed, open, false, () => { owner.repoSpaceOpen = open ? null : name; }))
        .child(div().flex_1().min_w(0).truncate().text_size(TEXT.label).text_color(routed ? t.dim : t.ansi1)
          .child(copyable(routed ? (routed.folder ?? routed.id) : "没有 Space：这个仓库的事件会被拒绝", { color: routed ? t.dim : t.ansi1 }))))
      .when(open, (el) => el.child(v_flex().w_full().p(4).rounded(RADIUS.card).border_1().border_color(t.border).bg(t.popover)
        .child(menuRow(`ingress-${name}-none`, "没有 Space（不投递）", { check: !routedId, onClick: (_e, cx) => pick(null, cx) }))
        .children(spaces.map((space) => menuRow(`ingress-${name}-${space.id}`, space.name ?? space.id, {
          hint: space.machine ?? null, check: space.id === routedId, onClick: (_e, cx) => pick(space.id, cx),
        })))))
      .when(Boolean(others.length), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim)
        .child(copyable(`其它仓库的映射：${others.join("，")}`, { color: t.dim }))))
      .when(Boolean(inputs), (el) => el
        .child(h_flex().w_full().items_center().gap(8)
          .child(div().w(56).flex_none().text_size(TEXT.label).text_color(t.dim).child(copyable("Since", { color: t.dim })))
          .child(div().w(300).flex_none().child(Input.new(inputs.since).text_size(TEXT.label)))
          .when(Boolean(owner.sourceDirty?.has(name)), (el) => el
            .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable("unsaved", { color: t.dim }))))
          .child(button(`ingress-since-save-${name}`, "Save", {
            kind: "primary", disabled: !owner.sourceDirty?.has(name),
            onClick: (_e, cx) => owner.saveSourceSince(name, cx) }))
          .child(div().flex_1().min_w(0).truncate().text_size(TEXT.label).text_color(t.dim)
            .child(copyable("回填起点：只读首次 poll，之后回到稳态回看；留空清除。", { color: t.dim }))))
        .child(h_flex().w_full().items_center().gap(8)
          .child(div().w(56).flex_none().text_size(TEXT.label).text_color(t.dim).child(copyable("Replay", { color: t.dim })))
          .child(div().w(190).flex_none().child(Input.new(inputs.replaySince).text_size(TEXT.label)))
          .child(div().w(190).flex_none().child(Input.new(inputs.replayUntil).text_size(TEXT.label)))
          .child(button(`ingress-replay-${name}`, owner.polling === name ? "…" : "Replay", {
            kind: "secondary", disabled: owner.polling === name,
            onClick: (_e, cx) => owner.replayNow(name, cx) }))))
      .child(div().text_size(TEXT.label).text_color(t.dim).child(copyable(status, { size: TEXT.label, color: t.dim })))
      // A refused Replay/Poll/Since on this row says so here, where it happened.
      .when(Boolean(owner.sourceErrors?.[name]), (el) => el.child(div().text_size(TEXT.label).text_color(t.ansi1)
        .child(copyable(`error: ${owner.sourceErrors[name]}`, { size: TEXT.label, color: t.ansi1, select: true }))))
      .when(Boolean(warnings.length), (el) => el.child(div().text_size(TEXT.label).text_color(t.ansi3 ?? t.dim)
        .child(copyable(`warning: ${warnings.join(" · ")}`, { size: TEXT.label, color: t.ansi3 ?? t.dim, select: true }))))
      .when(Boolean(cause), (el) => el.child(div().text_size(TEXT.label).text_color(t.ansi1).child(copyable(`error: ${cause}`, { size: TEXT.label, color: t.ansi1, select: true }))))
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
          .child(div().font_family("JetBrains Mono").text_size(TEXT.id).text_color(t.foreground).child(copyable(picked?.id ?? "—", { size: TEXT.id, color: t.foreground, mono: true, select: true })))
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
    const envelope = `{"source":"im","event":"im.message","subject":"…","revision":{"kind":"updated_at","value":"2026-12-09T10:00:00Z"},"space":"${spaceId}"}`;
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
    const saved = owner.ingressState.poll?.every;
    if (saved && !owner.pollEvery.content().text) owner.pollEvery.set_value(saved);
    const provider = owner.pullProvider;
    const label = provider === "github" ? "GitHub" : "GitLab";
    const checks = owner.ingressState.checks ?? { connections: {}, repos: {} };
    const connections = Object.entries(owner.ingressState.connections ?? {})
      .filter(([, connection]) => (connection.provider ?? "gitlab") === provider);
    const mine = new Set(connections.map(([name]) => name));
    const sources = Object.entries(owner.ingressState.sources ?? {})
      .filter(([, source]) => mine.has(source.connection ?? ""));
    const activity = owner.ingressState.activity?.sources ?? {};
    return v_flex()
      .child(pageHeading(label, `Collie 主动读 ${label};它不向 Collie 推送。`))
      .child(sectionLabel("Connection"))
      .child(owner.connectionCard(t, connections[0]?.[0] ?? provider, connections[0]?.[1] ?? { provider, enabled: true }, checks.connections?.[connections[0]?.[0] ?? provider] ?? null))
      .child(sectionLabel("Repositories"))
      .when(!sources.length, (el) => el.child(div().py(8).text_size(TEXT.label).text_color(t.dim)
        .child(copyable("还没有仓库。", { size: TEXT.label, color: t.dim }))))
      .children(sources.map(([name, source]) => repoRow(owner, t, name, source, list, activity[name] ?? null, checks.repos?.[name] ?? null)))
      .child(h_flex().w_full().gap(8).py(8).items_center()
        .child(div().w(240).flex_none().child(Input.new(owner.newSource).w_full().text_size(TEXT.label)))
        .child(div().flex_1())
        .child(iconButton("ingress-add-source", "mods/collie-chrome/plus.svg", (cx) => owner.addRepo(cx))))
      // Why a repository was not added: already listed, no connection yet, or a refused write.
      // Without this the button looks dead.
      .when(Boolean(owner.sourceError), (el) => el.child(div().pb(6).text_size(TEXT.label).text_color(t.ansi1)
        .child(copyable(`error: ${owner.sourceError}`, { color: t.ansi1, select: true }))))
}

export function pushPage(owner, t) {
    const list = owner.liveSpaces();
    const apps = Object.entries(owner.ingressState.apps ?? {});
    const first = apps[0]?.[1] ?? null;
    const spaceId = first?.space ?? list[0]?.id ?? "<space>";
    // The Space a new app files into: the first live one until the person picks another.
    const picked = list.find((space) => space.id === (owner.pushSpace ?? list[0]?.id)) ?? null;
    const activity = owner.ingressState.activity?.clients ?? {};
    const listener = owner.ingressState.listener ?? null;
    return v_flex()
      .child(pageHeading("Client", "通过 cli/http 请求 collie，投递消息。"))
      .child(sectionLabel("Apps"))
      .when(!apps.length, (el) => el.child(div().py(8).text_size(TEXT.label).text_color(t.dim).child(copyable("还没有 app。", { color: t.dim }))))
      .children(apps.map(([name, app]) => owner.appRow(t, name, app, activity[name] ?? null)))
      .child(h_flex().w_full().gap(8).py(8).items_center()
        .child(div().w(200).flex_none().child(Input.new(owner.newApp).w_full().text_size(TEXT.label)))
        .child(owner.spaceControl(t, "ingress-app", picked, owner.appSpaceOpen, false,
          () => { owner.appSpaceOpen = !owner.appSpaceOpen; }))
        .child(div().flex_1())
        .child(iconButton("ingress-add-app", "mods/collie-chrome/plus.svg", (cx) => owner.createApp(cx))))
      .when(owner.appSpaceOpen, (el) => el.child(owner.spaceList(t, "ingress-app", list, picked, false,
        (id, cx) => { owner.pushSpace = id; owner.appSpaceOpen = false; cx.notify(); })))
      .when(Boolean(owner.appError), (el) => el.child(div().pb(6).text_size(TEXT.label).text_color(t.ansi1).child(copyable(`error: ${owner.appError}`, { color: t.ansi1, select: true }))))
      .child(owner.examples(t, first, listener, spaceId));
}
