# Alma agent chat UI 调研：渲染与交互改造建议

> 来源：COLL-11（Space `collie`）Proof artifact `alma-agent-chat-ui-colli-1f35`。调研对象：Alma 的 agent chat UI 与 `collie-chat` 现状。证据为代码阅读与本地 bench，未做真实窗口帧测量。

结论：Alma 的流畅不是单点优化，而是四层配合——服务端只发增量 delta，客户端按消息累积并用账本对账，列表按行键只构建视口，渲染层做帧合并与块级 markdown 缓存。

collie-chat 每次日志变化都整表重建行和尺寸（本次实测 15,003 行单次流式帧：行推导 22–26 ms + 尺寸 4–5 ms），且日志源没有 token 级增量、行内 markdown 每帧整段交给 TextView。

建议分两步走：先做增量派生 + 稳定行键 + 刷新合并（低风险），再把消息拆成块级虚拟行并缓存 markdown（收益最大）；完整 Alma 化需要服务端 delta 协议，当前 JSONL 日志源做不到。

## 一、Alma 架构总览：数据 → 状态 → UI

Alma 把「传输/合帧」「状态对账」「列表布局」「内容渲染」拆成四层，每层都有稳定的数据身份（seq/epoch、SendKey、行 key、块缓存），所以每帧只处理真正变化的部分。

| 层 | 模块与关键位置 | 做什么 |
| --- | --- | --- |
| 服务端增量 | `electron/server.ts:3214` `computeDeltas`；流式循环 `33770–34090`；`33550` 写库节流 | 对比前后消息快照，产出带 `seq`/`epoch` 的 `message_delta`：`part_add`、`text_append`（只发长度差）、`tool_input_append`、`tool_output_set`、`tool_output_streaming` 等；先广播 delta 再走落库慢路径，DB 写入按 1s 节流。Go 版 `server-go/internal/turns/tracker.go` 用值身份避免重发未变的多 MB 输出。 |
| 预解码与合帧 | `desktop-native/internal/api/delta_event.go`；`internal/app/sf_frames.go:128` | 在 socket goroutine 上单遍解码 delta，避免大 tool output 卡 UI 线程；按 `(threadId, messageId)` 合并连续 delta，每批只 `win.Post` 一次；屏幕外 chat 最多每 500 ms 重绘。中继层另有 32 ms / 16 KB 的 `threadDeltaCoalescer`。 |
| 客户端累积与对账 | `internal/api/delta.go` Accumulator；`internal/ledger/ledger.go`；`shared/lib/threadStateLedger.ts:177,323,424`；`internal/app/events.go:422,479` | 按 seq 排序、乱序缓冲、按 epoch 丢弃旧流；快照只允许删除能证明过期的消息（tombstone 或快照请求时间晚于最后写入），其余只合并；`SendKey` 让乐观消息换成服务端 id 时行身份不变；`writeLive` 对同 id/slot/SendKey 做原地单元素替换，不拷贝整列表。 |
| 虚拟列表与布局 | `internal/app/app.go:745–748`；`third_party/mygo/ui/list.go:38,662,1340,1721`；`msg_toolcull.go:33`；`chatview_list.go:113` | 每线程一个 `ListState`：`FollowEnd` + `Smooth` + 120 fps + 估算行高 240；`plan` 只构建视口 ±2 行（`listOverscan=2`）；行高按块累计；键控锚点与 `glideToEnd` 平滑跟随；离视口 400 DIP 的已结算行直接不构建。 |
| 内容渲染与缓存 | `third_party/mygo/ui/markdown/view.go:21,211,228,291`；`messages_activity.go:357`；`messages_row.go:26`；`turnfold.go:53,127` | markdown 按块缓存（`paraCache`/`codeState`/`tableState`，只重排变更块），`Stream` 容忍半截语法；`msgInputCache` LRU 512；工具/思考按 turn 一键折叠；长文 >150 块懒加载；移动端另有按行块绘制与 `tailOnly` 增量派生。 |
| 性能基线 | `docs/perf/baseline-639fe6a95.md` | 记录每轮优化前后对比：D1 delta 处理 118.5 µs→6.77 µs、D2 工具输入解析 82 µs→0.77 µs、D4 流式全文正则 251.7 µs→5.54 µs、D6 300 行列表 24.94 ms→9.14 ms 等（引用其文档，本次未复测）。 |

**关键取舍**：Alma 宁可让服务端多做 diff 和账本判断，也不让 UI 每帧重算；一切缓存都以稳定身份（消息 id / SendKey / 块 key）为前提。

## 二、对比表：Alma vs collie-chat

| 维度 | Alma | collie-chat（现状） |
| --- | --- | --- |
| 数据源与更新粒度 | 服务端流式 delta（seq/epoch），客户端增量 apply；快照走账本只合并/对账 | 轮询磁盘 JSONL 日志（工作 1.5 s / 空闲 4 s，`main.js:1282–1335`）；只有完整 content block，无 `stream_event` 增量（`core/chat-log.js`） |
| 每次更新重建范围 | 只处理变更消息/块；`writeLive` 原地替换一行；markdown 只重排变更块 | `feed()` 每次 `version++`（`core/chat-log.js:911–913`）→ `rows()` 签名必 miss → `spaced(buildRows())` 遍历全部消息、`parts()` 正则、`foldOf` 整段 `wrapLines`（`main.js:2579–2799`）；`prepareSizes` 重建全量 Map + 6 个 typed array + 前缀和（`2944–3016`） |
| 虚拟化与测量 | `ui.List` 行键 + 视口 ±2；块级高度累计；键控锚点；离屏 culling | 手写 `transcriptWindow` ±600 px（`2510`）；绝对定位行；隐藏 measurer 每帧重测可见行（`4397–4460`）；测量队列上限 60，超出用字符数猜高度（`3028`） |
| 行身份与缓存 | `SendKey` / 稳定 phase key，乐观→服务端不换行；`msgInputCache` LRU；per-row 派生缓存 | `key()` 含 `streaming`/`open`/`clip` 等状态（`2862–2875`），流式结束即换 key 重挂载重测；`rowsCache` 命中后仍走 `prepareSizes`；无 per-item 派生缓存 |
| Markdown / 代码 | `markdown.Stream` 增量；块级缓存；代码高亮/mermaid/表格等按块懒加载 | 每个可见行把整段 markdown 字符串交给 `TextView.markdown`（`3329`）；代码块拆成 head+code 两行；折叠只按行裁剪（`shownLines`）；无块级解析缓存 |
| 流式节流 / 合帧 | 中继 32 ms / 16 KB 合并 + 客户端按消息批处理 + 每帧一次 Post + 120 fps | `FrameNotify` 每帧合并一次通知（`core/frame-notify.js`），但每次拉取日志仍触发全量派生；1.5 s 轮询粒度 |
| 发送 / 排队 / steer | 队列面板可点击编辑、拖拽排序、逐条 Steer、删除（`composer_queue.go:21–150`） | Enter 立即发送（工作中经终端 steer）；Ctrl+Enter 暂存队列，只能 Send now，不能编辑/排序/逐条 steer（`main.js:1382,1516`） |
| 审批 / 提问 | 工具调用内联审批/ask 卡（`hdc_ask.go:101`、`lead_detail.go:422`） | 时间线 strip 与 `ask/askend` 行（`cards.js`/`strips.js`），无工具内联卡、无输入框上方固定提问卡 |
| 折叠与滚动 | 整轮一键折叠工具+思考（`turnfold.go:53,127`）；稳定行键 + 键控锚点 | 单条折叠；展开改变行 key 与高度；hover 操作条每 6 px 触发通知（`main.js:4325–4328`）；滚动锚点仅 id/布尔 stick（`2484–2510`） |
| 历史分页 | 数据库/快照分页 | 读前页后 `rebuild()` 重喂全部记录（`main.js:1158,1234`）；`KEEP` 2000 截断也 rebuild |

## 三、collie-chat 卡顿与交互不自然的根因（按影响排序）

标注「事实」的是本次读代码/实测确认的；「推断」是从代码路径得出的用户体验判断，未在真实窗口测量。

1. **每次日志更新全量重建行（事实，已实测）**：`feed()` 即使没有新记录也 `version++`（`core/chat-log.js:911–913`），`rows()` 的签名含 version（`main.js:2579`），于是 `buildRows()` 遍历所有消息、对每条回复 `foldOf` 整段 `wrapLines`、`spaced()` 复制所有行（`2616–2799`）。本次 bench 15,003 行：`streamingRowsMs` 22–26 ms。**推断**：长会话每次 1.5 s 拉取或流式写入都会掉帧。
2. **尺寸表每次全量 O(N)（事实，已实测）**：`prepareSizes` 每次新建 `Map`、6 个 `Uint32Array(N)` 并全量前缀和（`main.js:2944–3016`）。行缓存命中时 `cachedRowsMs` 仅 0.004 ms，但 `cachedFrameMs` 仍有 3.3–5.5 ms；1.5k / 6k / 15k 行时 `streamingFrameMs` 为 5.2 / 12.4 / 31.2 ms，线性增长。
3. **没有 token 级流式（事实）**：日志读取只产出完整记录，`core/chat-log.js` 无 `stream_event` 处理；轮询在工作态 1.5 s、空闲 4 s（`main.js:1282–1335`）。**推断**：文本成块出现，缺少 Alma 那种平滑的增量显示。
4. **行 key 不稳定 + 可见行每帧重测（事实 + 推断）**：`key()` 把 `streaming`、`open`、`clip` 等状态编码进 key（`main.js:2862–2875`），流式结束即换 key；`measurer` 每帧把可见且已测的行重新加入 `visibleAgain`，并用隐藏副本再渲染一次（`4397–4460`）。**推断**：滚动/流式时增加布局、测量与重挂载抖动。
5. **markdown 无块级缓存（事实；开销为推断）**：每个可见行整段交给 `TextView.markdown`（`main.js:3329`、`3117–3122`、`3225`），长回复/代码块每次重解析。**推断**：这是 native 侧主要帧开销之一，但本次未单独 profile。
6. **高度靠猜测 + 队列上限 60（事实 + 推断）**：`guessBare` 按字符数估行高（`main.js:3028`），待测与重测都 `slice(0, 60)`（`4452–4455`）；宽度跨 8 px 桶就 `resetHeights` 并全量重算（`2926–2943`、`4296–4299`）。**推断**：折叠展开、加载更早、缩放窗口时会先按猜测定位再回填，出现跳动或滚动漂移。
7. **分页与截断走全量 rebuild（事实 + 推断）**：`loadEarlier` 和 `KEEP` 截断后都 `rebuild()` 重喂全部记录（`main.js:1158–1166`、`1234–1253`）。**推断**：向上翻历史有明显停顿。
8. **交互缺口（事实）**：队列只能 Send now，不能编辑/排序/逐条 steer（`main.js:1382,1516`）；审批与提问只是时间线 strip，没有工具内联卡和固定提问区；折叠按单条而非整轮；hover 操作条每 6 px 触发一次通知（`main.js:4325–4328`）。**推断**：这些是「交互不自然」的直接来源。

## 四、改造建议：3 个方案与取舍

| 方案 | 做什么 | 收益 / 风险 | 工作量 |
| --- | --- | --- | --- |
| A. 最小修补 | 增量派生尾部行 + 增量尺寸表；去掉 `visibleAgain` 每帧重测；行 key 去掉 `streaming` 状态；合并日志拉取与帧通知；保留高度跨宽度。 | 收益：15k 行流式帧从 ~31 ms 降到个位数（bench 可验证），消除重挂载与测量抖动。风险：仍整段 `TextView.markdown`；无 token 流式。 | 小（1–2 天） |
| B. 分阶段块级渲染（推荐） | 在 A 基础上把消息拆成块级虚拟行（段落/代码/思考/工具），稳定块 key + 块级 markdown 缓存 + 代码懒渲染 + 离屏 culling；列表补齐键控锚点/FollowEnd 平滑跟随。 | 收益：最接近 Alma 的帧预算；长回复/代码/工具密集会话收益最大。风险：块级行高与折叠/复制/选择/查找交互需重做；需真实窗口验证。 | 中（1–2 周） |
| C. 完整 Alma 化 | 服务端/agent 适配层输出 delta 协议（`text_append`/`tool_output` 等）+ 客户端累积器 + 快照账本 + 队列面板/内联审批/整轮折叠。 | 收益：流式文本、断线重连、乐观消息、交互都对齐 Alma。风险：需要改 agent 日志/协议层，跨仓库；当前 Claude/Codex/omp 日志没有 token 事件，只能做块级近似。 | 大（数周） |

> **推荐：先 A 后 B，暂不做 C**
>
> A 的改动集中在 `mods/collie-chat/main.js` 的 `rows()`/`prepareSizes()`/`measurer()`，风险低且能立刻用 bench 验证；B 解决 markdown 重解析与块级虚拟化，是长回复卡顿的根因；C 依赖日志/协议源，当前拿不到 token 增量，投入产出比最低。

**具体改动点（按顺序）**

1. `rows()`：按 `conv.items` 的稳定 id 做 per-item 缓存，只重建最后一条变化消息；`spaced()` 只复制受影响区间；`feed()` 空读取不 `version++`。
2. `prepareSizes()`：用 keyed 高度 Map + 块级前缀和（参考 Alma `listHeights`），只重算变化行，让缓存命中帧不再 O(N)。
3. `key()`：去掉 `streaming` 等瞬态状态（或拆成行 key 与内容 revision），避免流式结束重挂载。
4. `measurer()`：删除 `visibleAgain` 每帧重测；只测新增/变更行；提高队列上限或按视口分批。
5. 宽度变化：不清空全部测量，按比例缩放并按需重测可见行，保留 keyed 高度。
6. 渲染：把长回复拆成块级行；markdown 按块缓存；代码块懒渲染；离屏已结算行不构建（参考 `msg_toolcull.go`）。
7. 交互：队列支持编辑/排序/逐条 steer；审批与提问做成工具内联卡 + 输入框上方固定条；整轮折叠；hover 状态更新合并/节流，避免每 6 px 触发整页 notify。

## 五、证据（本次运行）

以下命令均在当前 worktree 于本次任务中运行（Apple M4 Pro，macOS 26.6.2，bun 于 `/opt/homebrew/bin/bun`）；Alma 的性能数字来自其仓库文档，不是本机复测。

`bun mods/collie-chat/bench/rows.js`（默认 5,000 条消息 → 15,003 行）：流式帧 25.96 ms，其中行推导 22.09 ms、尺寸 3.88 ms；缓存命中帧 3.35 ms。

```json
{
  "rows": 15003,
  "rounds": 40,
  "coldRowsMs": 49.707,
  "cachedRowsMs": 0.004,
  "cachedFrameMs": 3.346,
  "rowCacheEntries": 1,
  "rowCacheHits": 122,
  "heightCacheEntries": 2,
  "heightCacheHitRate": 0,
  "streamingFrameMs": 25.962,
  "streamingRowsMs": 22.087,
  "streamingSizesMs": 3.875,
  "totalHeight": 830227
}
```

同脚本三档规模（`CHAT_BENCH_ROWS=500/2000/5000`）：行推导/尺寸随行数线性增长，验证 O(N)。

```text
rows=1503   cold=6.896   cachedFrame=0.224  streamingFrame=5.161   (rows 4.540 + sizes 0.621)
rows=6003   cold=30.836  cachedFrame=2.083  streamingFrame=12.426  (rows 10.532 + sizes 1.894)
rows=15003  cold=55.576  cachedFrame=4.716  streamingFrame=31.181  (rows 25.945 + sizes 5.236)
```

`bun test mods/collie-chat/tests/performance.test.js`：15 通过，0 失败（行缓存正确性、测量有界/增量、LRU、帧通知合并、测量队列跟随视口）。

```text
15 pass
0 fail
55 expect() calls
Ran 15 tests across 1 file. [62.00ms]
```

collie-chat 全量派生、尺寸计算与每帧重测的代码位置（`mods/collie-chat/main.js:2579–2614`、`2944–2956`、`4452–4455`）。

```js
// mods/collie-chat/main.js:2579-2614
rows() {
  const version = `${this.convGeneration ?? 0}:${this.conv?.version ?? 0}`;
  ...
  if (this.rowsCache?.signature === signature) {
    this.rowCacheHits = (this.rowCacheHits ?? 0) + 1;
    return this.rowsCache.rows;
  }
  const rows = this.spaced(this.buildRows());
  ...
}

// main.js:2944-2956
prepareSizes(rows, keys, force = false) {
  const indexes = new Map(keys.map((key, index) => [key, index]));
  const sizes = new Array(rows.length);
  const rowOffsets = new Array(rows.length + 1);
  ...
  const textLens = new Uint32Array(rows.length);
  const codeLens = new Uint32Array(rows.length);
  const stepsLens = new Uint32Array(rows.length);
  const whoFlags = new Uint32Array(rows.length);
  const pathsLens = new Uint32Array(rows.length);
  const cardLines = new Uint32Array(rows.length);
}

// main.js:4452-4455
const pending = [...this.measureQueue].filter((i) => nearKeys.has(keys[i])).slice(0, 60);
const visibleAgain = keys.slice(this.range?.start ?? 0, this.range?.end ?? 0)
  .map((key, offset) => offset + (this.range?.start ?? 0))
  .filter((i) => this.heights.has(keys[i]) && !this.measureQueue.has(i));
const order = [...new Set([...pending, ...visibleAgain])].slice(0, 60);
```

Alma 的增量、合帧与虚拟列表入口（`electron/server.ts:3214`、`desktop-native/internal/app/sf_frames.go:128`、`desktop-native/third_party/mygo/ui/list.go:662`）。

```go
// electron/server.ts:3214
computeDeltas(messageId: string, threadId: string, currentParts: UIPart[], broadcastMessageId?: string): MessageDelta[] {
  const deltaMessageId = broadcastMessageId ?? messageId;
  const state = this.states.get(messageId);
  ...
}

// desktop-native/internal/app/sf_frames.go:128
// sfDelta decodes a message_delta once on the socket goroutine, coalesces
// consecutive deltas for the same (threadId, messageId) while the UI thread is
// busy, and requests at most one redraw when an affected chat is on screen.
func (a *App) sfDelta(ev api.Event) { ... }

// desktop-native/third_party/mygo/ui/list.go:662
func (s *ListState) plan(e *node, n int) (a, first, last int) {
  ...
  last = a
  for yy := y; last < n && yy < view && last-a < listMaxRows; last++ { yy += hs.height(last) + gap }
  first = a
  for yy := y; first > 0 && yy > above && a-first < listMaxRows; { first--; yy -= hs.height(first) + gap }
  return a, max(0, first-listOverscan), min(n, last+listOverscan)
}
```

Alma 仓库 `docs/perf/baseline-639fe6a95.md` 记录的基线（引用，本次未复测）。

| 指标 | 优化前 | 优化后 | 手段 |
| --- | --- | --- | --- |
| D1 delta 处理（1,000 条消息线程） | 118.5 µs / 366.4 KB | 6.77 µs / 3.01 KB（17.5×） | 帧合并 + 原地 live 更新，绕过整表拷贝与 VanishGuard |
| D2 工具输入解析（20 个 tool part/帧） | 82.0 µs / 86.7 KB / 301 allocs | 0.77 µs / 0.5 KB / 1 alloc（106.8×） | `msgInputCache` LRU 缓存 |
| D4 流式全文正则（15 KB 回复） | 251.7 µs / 138.6 KB | 5.54 µs / 40.9 KB（95.2×） | 块级缓存 + 尾部快路径 |
| D6 列表（300 行，hover） | 24.94 ms / 25,520 allocs | 9.14 ms / 16,500 allocs（2.73×） | `ui.List` 虚拟化 + 视口 culling |

## Not proven

- 未在真实 GPUI 窗口测量帧时间、滚动体感或输入延迟；bench 只测 JS 侧行推导与尺寸计算，不含 native 布局/绘制。
- `TextView.markdown` 每帧整段重解析的开销未单独 profile，根因第 5 条的成本判断属推断。
- Alma 的性能数字引用自其仓库文档，未在本机复测。
- 未实测 token 级流式与 1.5 s 轮询的用户体感差异；只从代码确认当前日志源没有增量事件。
- 改造方案未实现、未验证收益；A/B 的收益估计需实现后用同一 bench + 真实窗口确认。
- 未采集真实会话的行数/消息长度分布，也未做多 agent 并发负载测试。
- Alma 移动端与部分 postmortem 结论只读自源码/文档，未运行其 App 验证。
