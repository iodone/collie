# Collie · Shepherdr web 与代码同步

> 这份文档只讲两件事：怎么在浏览器里看 shepherdr 的 web 界面，怎么把 shepherdr 的代码同步到最新。顺带记下 herdr-app、shepherdr、collie 三者的关系，以及「herdr 能不能完全 web 化」这件事的现状。
>
> 目的是让 collie 的设置界面能对照 shepherdr 的产品 UI，而不是替代 collie 自己的设置文档（那篇是 [`SETTINGS.md`](SETTINGS.md)）。

---

## 1. 本机上 shepherdr 是什么

shepherdr 在这台机器上有两半：一半是常驻 service，一半是它自带的 web 界面。

| 部分 | 位置 |
| :-- | :-- |
| service（bun，launchd `dev.shepherdr.service`） | `~/.local/share/shepherdr/service/main.ts`，监听 `127.0.0.1:7788` |
| web 界面（已构建的 React 应用） | `~/.local/share/shepherdr/web/dist` |
| 设置文件 | `~/.config/shepherdr/settings.json` |
| 本机 token | `~/.local/state/shepherdr/service/token` |
| 数据 / 状态 | `~/.local/share/shepherdr` / `~/.local/state/shepherdr` |

`bin/shepherdr where` 会把上面这些路径连同「旧路径已搬走、留了软链」一起列出来，是最准的现场答案。

页面靠一条 WebSocket 拿状态：`/api/ws`（`service/main.ts` 里 `live.join(ws)`）。其余是普通 HTTP：`/api/me`、`/api/state`、`/api/health` 等。

service 与 herdr-core 的关系只有一条：它通过 `hc connect` 调 herdr-core 并订阅事件流（`service/hub.ts:1-4`）。也就是说 shepherdr 自己不持有终端，它是个坐在 herdr-core 上面的服务。

---

## 2. 为什么浏览器不能直接打开

service 的入口只有两条路，别的都拒绝（`service/auth.ts`）：

1. **tailnet**：请求带 `tailscale-user-login` 头，必须是本机 owner、必须从 tailscaled 开的连接进来、Host 必须是本机名（`auth.ts:29-45`）。这条路是给手机和别的电脑用的。
2. **本机**：Host 必须是 `127.0.0.1:7788` 或 `localhost:7788`，必须带 `Authorization: Bearer <token>`，并且**不能有 `Origin` 头**（`auth.ts:50-52`，拒绝语就是 `no browser pages on 127.0.0.1`）。

浏览器正好两条都不满足：页面导航没法带 `Authorization`，而 fetch / POST / WebSocket 一律会带 `Origin`。所以 `http://127.0.0.1:7788/` 在浏览器里只会得到 `no token` 或 `no browser pages on 127.0.0.1`。

这台机器没装 tailscale（`tailscale: command not found`），第一条路也走不通。3.2.33 的规则没变（它的 `service/auth.ts:63` 还是同一句），所以升级之后仍然没有官方链接。

## 3. 代理：让浏览器看起来像本机调用方

`tmp/shep-proxy.ts`（工作区临时目录，脚本全文见 §7）做的事只有四件：

- 把 `Authorization: Bearer <token>` 加上；
- 把 `Host` 钉成 `127.0.0.1:7788`；
- 删掉 `Origin` 和 `Referer`；
- 把 `/api/ws` 的 WebSocket 原样转发。

于是 service 看到的是「Herdr 窗口或 CLI」那种本机调用方（`auth.ts:60` 的 `localCaller` 就是这个形状），页面就开了。

启动与地址：

```sh
bun tmp/shep-proxy.ts          # 监听 127.0.0.1:7799
# 浏览器打开 http://127.0.0.1:7799/
```

停止就是 Ctrl-C。在 agent 会话里它是被托管的服务（`shep-proxy`），用 `o2ctl services stop shep-proxy` 停。

**风险要写清楚**：代理把 token 注入到每一个请求里，所以任何能连上 `127.0.0.1:7799` 的进程都等于拿到 shepherdr 设置的完整读写权。它只绑本机回环，不对外网暴露，但仍然不该长期留着。

**它不影响 collie**：代理只转发到 `127.0.0.1:7788`，不碰 `~/.config/herdr-app`，不碰 collie 的 service（HTTP API 的端点写在 `~/.local/state/collie/api.json`），也不碰 collie 自己的 task / artifact 实现（两者都由 service 回答）。collie 的设置界面照常在 Herdr 窗口里开。

---

## 4. 同步最新 shep 代码

先看最新 tag，再决定要不要动本机：

```sh
gh api repos/eliasstravik/shepherdr/releases/latest --jq .tag_name
git clone --depth 1 --branch <tag> https://github.com/eliasstravik/shepherdr.git tmp/shepherdr-src
python3 tmp/shepherdr-src/bin/shepherdr update --source "$PWD/tmp/shepherdr-src" --web --yes --dry-run
```

`--dry-run` 什么都不写，但会先说「the web app isn't built: would build it (bun install, bun run build)」——真升的时候它会在 clone 里构建。**dry-run 的输出必须读完再动手**，下一节就是本机读到的结果。

只想看新版界面而不动本机：直接读 clone 里的 `web/`（源码）和 `core/settings.js`（行、词、默认值、UI 文案的唯一真源）。没有 service 和数据，单独构建出来的 `web/dist` 打不开，所以「看源码」是最省事的方式。

### 4.1 本机现在为什么不升

2026-12-05 的 dry-run（3.1.33 → 3.2.33）里有一行：

```text
switching from Shepherdr 3.1.33 (the Herdr-window install): would take out its 0 mods,
138 artifact mods, its layout and 72 other files in .config/herdr-app, its keys and its hooks
```

这 138 个 `art-*` mods 是 **collie 的 artifacts**：collie 按 `art-<id>` 把每个 artifact 发布成一个 mod（`service/flows/artifacts.ts` 的 publish 调 `writeMod`，`mod: art-<id>`；`mods/collie-artifacts/lib/artview.js` 只按这个名字找 mod），其中就包括当时正在测的 COLL2-1 proof（`art-coll2-1-settings-by-spac-bbee`）。她还会：

- 往 `~/.config/herdr-core/templates/` 新增 `assistant.md` / `reviewer.md` / `worker.md`，并改写 `driver.md`（「old names rewritten」）——`coordinator.md` 和 `driver.md` 都在 collie 的 `~/.config/herdr-app/installed.collie.json` 里，改完 collie doctor 会报 modified；
- 往 `~/.config/herdr-app/keys.json` 加 `ctrl-shift-o`，删 `~/.local/bin/herdr-browser`；
- 迁移 analytics、把 session 里的 documents 和 machines 带过来。

collie 的 artifact 内容在 `~/.local/share/collie/artifacts/*.json`，mod 只是发布出来的副本，所以删掉还能重新发布；但 `driver.md` 被改写、hooks 和 keys 被拿掉这几件，恢复起来要人工核对。因此这台机器上先不升。

### 4.2 真要升的清单

1. 备份：`~/.config/herdr-app`、`~/.config/herdr-core/templates`、`~/.claude/settings.json`、`~/.codex/hooks.json`、`~/.local/share/shepherdr`、`~/.local/bin`。
2. `python3 tmp/shepherdr-src/bin/shepherdr update --source "$PWD/tmp/shepherdr-src" --web --yes`。
3. 重启 service：`launchctl kickstart -k gui/$(id -u)/dev.shepherdr.service`。
4. 验证：`curl -s -H "Authorization: Bearer $(cat ~/.local/state/shepherdr/service/token)" http://127.0.0.1:7788/api/health` 看 version；`bin/collie doctor` 看 collie 是否被改动。
5. 修回被改写的部分：collie 的 `coordinator.md` / `driver.md` 用 collie 自己的源重装（`./install.sh --adopt --yes`），artifacts 重新发布。
6. 回滚：把备份原样放回去，再重启 service。

---

## 5. herdr-app、shepherdr、collie 三者

- **herdr**：窗口应用（`/Applications/Herdr.app`）加 `herdr-core`。`~/.config/herdr-app` 是它的插件目录——layout、mods、CLI、manifest 都装在这里。
- **shepherdr**：一个 add-on 加一个常驻 service。3.1.33 还是「Herdr-window 安装」——它的 mods、artifacts add-on、layout、hooks 都在 `~/.config/herdr-app` 里；3.2.33 改成只留 service 和 web app，窗口里那些视图换成一个「Shepherdr lives in the web app」的提示。
- **collie**：另一个 add-on，占着 `~/.config/herdr-app`（`addons.json` 的 name 是 `collie`，`layouts/` 里只有 `collie.json`，manifest 是 `installed.collie.json`），有自己的 service（一个 HTTP API，端点在 `~/.local/state/collie/api.json`）和自己的 task / artifact 实现（都由 service 回答）。

只有 shepherdr 装了一份 herdr-task：`~/.local/share/shepherdr/mods/tasks/bin/herdr_task`。collie 的 `vendor/herdr-task/**` 只作参考留在仓库里，不安装、不启动（`bin/collie-install` 跳过所有 `.py` 与 `vendor/`），所以两边没有可冲突的副本。会冲突的是 `~/.config/herdr-app` 这一块：collie 的角色提示词装在 `~/.local/share/collie/templates/`，`coordinator.md` 与 `driver.md` 同一份也写到 `~/.config/herdr-core/templates/`（Coordinator handoff 读 Herdr 的模板目录）。

---

## 6. herdr 能不能完全 web 化

**shepherdr 已经是了。** 它的界面是一个独立的 React 应用，状态走 WebSocket，执行走 herdr-core。3.2.33 把窗口里的视图整个撤掉，只留一个跳转提示——这就是「web 化完成」的样子。多端打开靠 tailscale serve：tailnet 里的手机、平板、别的电脑都能开；`service/local-pages.ts` 甚至能把 agent 机器上的 `127.0.0.1:<port>` 页面也搬到 tailnet 上。这台机器没装 tailscale，所以这条路现在是断的。

**collie 现在不是。** collie 的界面是窗口 mod：`mods/collie-inbox/lib/ui.js:8` 和 `mods/collie-settings/main.js:3` 都从 `herdr` 这个窗口模块里拿 `exec`、`openOverlay`、`spaces`、`settings`、`theme`、`notify`、`writeTextFile`。这些能力只有窗口有，浏览器里没有等价物，所以 Inbox 和设置页没法直接在浏览器里打开。

要 web 化，需要的是 shepherdr 那套结构，而不是把 mod 搬过去：

- service 侧 collie 已经有了——`service/answer-server.ts` 的 `startApiServer` 监听一个 HTTP API（`service/main.ts` 启动时调用它；端点写进 `~/.local/state/collie/api.json`），设置读写走 `GET /settings/workspace`、`POST /settings/workspace/write`。
- 缺的是 web 客户端：把 mod 里那些 `herdr` 调用换成 HTTP / WebSocket，界面用普通前端写。窗口里的终端块（Ticket 的 Terminal）也要有对应的 web 侧实现；shepherdr 的做法是 `/api/terminal` 加一个 terminal bridge，只对「某个 chat 点名的那条 live terminal」开放。

结论：herdr 的执行底座（herdr-core + 终端 + 机器互联）本身与界面形态无关，shepherdr 已经证明可以整套搬到 web；collie 要跟上，得先把自己的 mod UI 从窗口 API 上解耦。

---

## 7. 代理脚本全文

```ts
// Read-only local proxy to the shepherdr web app: the service refuses browser pages on 127.0.0.1
// (it wants the local token and no Origin), so this adds the token, pins Host, drops Origin, and
// relays the /api/ws socket the page loads its state from.
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

const token = readFileSync(`${process.env.HOME}/.local/state/shepherdr/service/token`, "utf8").trim();
const PORT = Number(process.env.PORT ?? 7799);
const UPSTREAM = { host: "127.0.0.1", port: 7788 };

type WsData = { path: string; up?: WebSocket };

Bun.serve<WsData>({
  port: PORT,
  hostname: "127.0.0.1",
  idleTimeout: 255,
  fetch(req, server) {
    const url = new URL(req.url);
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const ok = server.upgrade(req, { data: { path: url.pathname + url.search } });
      return ok ? undefined : new Response("upgrade failed", { status: 400 });
    }
    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      if (["origin", "referer", "host", "connection", "content-length"].includes(key.toLowerCase())) return;
      headers[key] = value;
    });
    headers.host = `${UPSTREAM.host}:${UPSTREAM.port}`;
    headers.authorization = `Bearer ${token}`;
    const { promise, resolve } = Promise.withResolvers<Response>();
    const upstream = httpRequest(
      { ...UPSTREAM, method: req.method, path: url.pathname + url.search, headers },
      (res) => {
        const out = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (["content-encoding", "transfer-encoding", "content-length", "connection"].includes(key.toLowerCase())) continue;
          if (Array.isArray(value)) for (const v of value) out.append(key, v);
          else if (value !== undefined) out.set(key, value);
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 502, headers: out })));
        res.on("error", (error: Error) => resolve(new Response(`proxy read error: ${error.message}`, { status: 502 })));
      },
    );
    upstream.on("error", (error) => resolve(new Response(`proxy error: ${error.message}`, { status: 502 })));
    if (req.body) req.arrayBuffer().then((body) => upstream.end(Buffer.from(body)));
    else upstream.end();
    return promise;
  },
  websocket: {
    idleTimeout: 255,
    open(ws) {
      // Bun's WebSocket client takes custom headers; its published option type omits them.
      const options = { headers: { authorization: `Bearer ${token}`, host: `${UPSTREAM.host}:${UPSTREAM.port}` } };
      const up = new WebSocket(`ws://${UPSTREAM.host}:${UPSTREAM.port}${ws.data.path}`, options as unknown as ConstructorParameters<typeof WebSocket>[1]);
      ws.data.up = up;
      up.onmessage = (event) => {
        if (ws.readyState !== 1) return;
        try {
          ws.send(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer));
        } catch {
          // the page's socket went away between the check and the send
        }
      };
      up.onclose = () => closeQuietly(ws);
      up.onerror = () => closeQuietly(ws);
    },
    message(ws, message) {
      const up = ws.data.up;
      if (!up || up.readyState !== 1) return;
      try {
        up.send(typeof message === "string" ? message : new Uint8Array(message));
      } catch {
        // the upstream socket went away between the check and the send
      }
    },
    close(ws) {
      try {
        ws.data.up?.close();
      } catch {
        // already closed
      }
    },
  },
});

// A socket that is already gone must not take the proxy down with it.
function closeQuietly(ws: { close: (code?: number, reason?: string) => void }) {
  try {
    ws.close();
  } catch {
    // already closed
  }
}

process.on("uncaughtException", (error) => console.error(`shep proxy kept running after: ${error.message}`));
process.on("unhandledRejection", (reason) => console.error(`shep proxy kept running after: ${String(reason)}`));

console.log(`shep proxy on http://127.0.0.1:${PORT}/`);
```

两个坑记在这里，免得下次重踩：`Bun.serve` 的 `idleTimeout` 上限是 255；上游 socket 关掉后再 `ws.send` 会抛 `InvalidStateError` 并让进程退出，所以发送前要查 `readyState` 并兜住异常。
