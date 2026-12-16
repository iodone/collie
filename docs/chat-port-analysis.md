# Chat 页面对 Shepherdr 的移植分析

分析对象：Shepherdr 3.2.32（`web/plugins/chat`，React/TS）与 Collie 当前 `mods/collie-chat`（GPUI/JS）。
目标：只移植 UI 与交互机制，不引入 Shepherdr 的产品概念；同时让 Collie chat 的性能高于 Shepherdr。
状态：分析稿；§5 的 Batch A（性能骨架）已落地在 `mods/collie-chat`，§3 描述的是改造前的成本，Batch B / C 仍待做。

## 结论

Collie 不需要移植 Shepherdr 的 chat 代码。两边运行时不同，直接搬文件只会带来第二套状态模型。值得移植的是四类机制：

1. **滚动语义**：离底多远才出「回到底部」、回到底部时显示多少条新消息、问题卡片在下方时怎么提示。
2. **行派生缓存**：把「消息 → 行」的计算从每帧重算改成按签名失效（已实现）。
3. **增量测量**：只测量可见区和新增行，高度缓存有界。
4. **超长内容处理**：长粘贴在输入框里折叠成 chip，长消息在记录里折叠成前几行。

Collie 的虚拟列表和分页骨架已经具备，行派生缓存与有界高度缓存已经实现（`rowsCache`、LRU `heights`、`measureQueue`）；剩下的是本节之外的交互移植。**性能改造应放在交互移植之前**，否则新增交互会继续加重同一热点。

## 一、架构对照

| 维度 | Shepherdr web chat | Collie `mods/collie-chat` |
| --- | --- | --- |
| 渲染 | React 组件树，消息全量在 DOM，keyed diff | GPUI `v_virtual_list`，只画可见行 |
| 行派生 | `shownOf()` + `useMemo`，依赖变化才重算 | `rows()` 按签名缓存，命中直接返回同一数组；签名变化才 `buildRows()` + `spaced()` |
| 高度 | 浏览器布局，无显式测量 | 离屏 `measurer()` 逐行测量，回填 `heights` |
| 滚动 | 原生 `scrollTop` + `ResizeObserver` | 自己维护 `scrollTop` 估计 + `pinned` 标志 |
| 分页 | 每页 80，滚到顶加载；最新页没有真人消息时自动补页 | 每页 80，滚到顶加载；无自动补页 |
| 订阅 | `useSyncExternalStore` 细粒度选择 | 模块级 `cx.notify()` 整体重绘 |
| 工作指示 | 按 turn 保持最后一步，默认 "Thinking" | `doingWords()` 实时推导，步骤切换时可能闪空 |

两边的消息来源相同，都是 agent 的 session log；差的是「log 变化后怎么把变化落到屏幕上」。

## 二、可移植的交互差异

按价值排序。P0 是「用户能立刻感觉到」的，P1 是「长会话才暴露」的，P2 是可选打磨。

### P0-1 回到底部按钮显示新消息数

- Shepherdr：离开底部超过 `OFF_PX = 240` 才显示按钮；按钮带 `N` 条新消息，超过 99 显示 `99+`；只统计对方发来的，不统计自己发的；滚动位置变化时用基线行 id 计算增量（`web/plugins/chat/newest.ts:6,26`）。
- Collie：只要 `!pinned` 就显示一个没有计数的「最新」按钮；问题卡片在下方时换成「N questions below」（`mods/collie-chat/main.js:3897-3912`）。
- 建议：保留现有按钮外观，补计数与 240px 阈值；`pinned` 与基线拆开，基线只在「从底部滚走」的那一刻记录。问题提示继续优先于消息计数。

### P0-2 最新页没有真人消息时自动补页

- Shepherdr：打开会话时如果最新 80 条里真人/agent 的正常消息不足 3 条（`ENOUGH = 3`），自动再读上一页，最多 5 页（`TRIES = 5`），避免打开一个只有工具行的空页面（`web/plugins/chat/hold.ts:38,41`）。
- Collie：只读一页；如果这一页恰好全是工具输出或任务行，页面看起来是空的，要用户自己往上滚才出现内容。
- 建议：把补页条件做成 `records` 级而非 DOM 级，打开时同步补齐，再一次性 `rebuild()`，避免多次跳动。

### P0-3 工作指示按 turn 保持

- Shepherdr：最后一步在工作指示上保持到下一步出现；新一轮（最后一条用户消息）开始时清空；没有步骤时显示 "Thinking"（`web/plugins/chat/typing.ts:92`）。
- Collie：`doingWords()` 每帧从当前 log 推导。工具切换的间隙、log 尚未落盘的瞬间，文字会退回泛化的 "Working"，看起来像卡住。
- 建议：在 chat 实例上记住 `{ turnId, step }`；`turnId` 取最后一条用户消息 id；只在该 turn 内复用，turn 变化即失效。

### P1-1 长粘贴折叠成 chip

- Shepherdr：超过 25 行或 2500 字符的粘贴变成 chip，显示行数/字符数和前 80 字；可展开阅读、放回输入框编辑、单独删除；发送时按原样拼在键入文字之后（`web/plugins/chat/fold.ts:8-18`）。
- Collie：超过 8 KB 或 200 行的粘贴直接落成附件文本文件（`mods/collie-chat/main.js:273-289`）。行为可用，但用户看不到粘贴内容，也无法只删其中一段。
- 建议：这是产品取舍点。保留「落文件」作为兜底，同时在输入框上方增加可折叠的粘贴条；发送时仍走文本，不改变 agent 收到的东西。

### P1-2 折叠阈值与消息折叠统一

- Shepherdr：消息超过 30 行或 3000 字符才折叠（`fold.ts:11,17`），规则是显式的。
- Collie：按估算高度判断（`FOLD = 20` 行、`FOLD_TALL = 28` 行，`main.js:128`），宽度变化会影响是否折叠，用户难以预期。
- 建议：改为「行数或字符数」双阈值，与粘贴阈值共用常量；高度只用于裁剪显示，不用于判定是否折叠。

### P1-3 离底状态按会话保存

- Shepherdr：`newest.ts` 用模块级 `Map` 按 chat key 保存离底状态和基线，切走再切回来仍然知道「你上次看到哪」。
- Collie：状态在 chat 实例上，跨会话切换会重置。
- 建议：复用 collie 的 shared 存储，键带 chat path；只存 `{ lastSeenId, leftAt }`，不存滚动像素。

### P1-4 页面返回与窗口尺寸变化时的贴底

- Shepherdr：`ResizeObserver` 在布局后、绘制前修正滚动，只在「本来就在底部」时生效（`web/plugins/chat/stick.ts:5`）。
- Collie：`on_size_change` 与测量回填都会置 `stick`，但输入框高度、卡片出现等「下方区域」变化依赖 `below` 签名字符串比较（`main.js:3831`）。签名漏项时会停在半空。
- 建议：把「下方区域」变化改成显式的布局版本号；所有会改变列表底部位置的元素递增版本，不再拼接字符串。

### 明确不移植

| Shepherdr 概念 | 不移植的原因 |
| --- | --- |
| `published` / `artifactLine` / `videoLine` | Shepherdr 的产物发布模型，Collie 用 Artifact 与 task delivery |
| `backgroundWords`、reviewer 命名 | 属于 Shepherdr 的角色体系，Collie 用 Driver/Worker 命名（issue #46） |
| web 路由、`useSnap`、snapshot store | Collie 是 GPUI mod，状态源是 `live.js` 与 service |
| 全量 DOM 消息列表 | 与 Collie 虚拟列表方向相反，不引入 |
| "Assistant" 显示名 | Collie 应显示 Coordinator，不沿用 |

## 三、Collie 的性能解剖

### 3.1 全量重建的成本（已缓存）

原列出的五步是全量重建时的成本，不是每帧成本：`rows()` 命中缓存时只做一次签名字符串比较；`keys`/`contents`/`sizes` 随缓存复用；`totalHeight` 增量维护（`main.js:2393-2415,2728-2732,3839`）。

改造前：按 2000 条记录、每条约 2 行估算，`R ≈ 3000-4000`。流式输出时 `cx.notify()` 的频率跟随 log 追加，一秒内可能十几次。于是每秒有数十万次对象分配与数组遍历，全部发生在 UI 线程。现在这些只发生在签名变化的那一次重建里。

### 3.2 高度缓存有界（LRU）

`key(x)` 不含 `text.length`，流式行用 `streaming` 标记；`heights`/`measuredAt` 是 LRU（上限 `2 × 行数`）；宽度按 8 px 分桶，桶变化时按比例保留估算值（`main.js:2663-2672,2695-2727,3836-3838`）。

### 3.3 测量队列

`measurer()` 是队列式的：变化的行入 `measureQueue`，每帧只处理可见区 ± 一屏、最多 60 行；没有全量排序和定时重测（`main.js:3926-3966`）。

### 3.4 Shepherdr 为什么没有同类问题

Shepherdr 不维护高度表，浏览器负责布局；`useMemo` 让行派生只在数据变化时发生；`useSyncExternalStore` 让离底计数变化才触发组件更新。它的弱点是 DOM 节点多、首屏慢，Collie 的虚拟列表恰好补上这一点。两者的优势可以合并，但合并点在「派生缓存」而不是「换渲染方式」。

## 四、性能目标与验收

不做「感觉更快」的验收，用可复现的指标：

| 指标 | 目标 | 测量方法 |
| --- | --- | --- |
| 流式帧成本 | 每帧与 `R` 无关，只与可见行 + 新增行有关 | 在 `render()` 首尾打点，记录 `R`、耗时；构造 5000 行日志 |
| 打开首屏 | 5000 行日志 < 100 ms 到可交互 | 合成日志 + 冷启动 |
| 滚动 | 连续滚动 10 秒无掉帧（≥55 fps） | 现有窗口 + 屏幕录制或 GPUI 帧计时 |
| 高度缓存 | 条目数 ≤ 2 × 当前行数 | 运行时 HUD 或测试断言 |
| 内存 | 30 分钟流式会话增长 < 50 MB | 进程 RSS 采样 |
| 每次 notify 的派生 | 缓存命中时 < 1 ms | 打点 |

建议增加一个仅开发模式可见的 HUD：`R`、可见行数、本帧耗时、缓存条目数、最近一次 rebuild 原因。它同时服务于性能验收和后续回归，默认关闭，通过 chat 菜单或快捷键打开。

## 五、实施切分

### Batch A：性能骨架（不改视觉）——已落地

六项都已实现（`rowsCache`、增量 `totalHeight`、LRU `heights`、`measureQueue`、8 px 宽度分桶、`FrameNotify` 合并），现状见 §3。

1. **行派生缓存**：给 `Conversation` 加单调递增的 `version`；`rows()` 结果按 `{ version, widthBucket, opened, findQuery, cardsSig, folded }` 缓存。缓存失效时整表重建，命中时返回同一数组引用。
2. **增量总高**：维护 `totalHeight`，行高变化时做差值更新，不再每帧 `reduce`。
3. **有界高度缓存**：key 去掉 `text.length`，流式行用 `streaming` 标记；内容变化只重测该行。`heights` 改为 LRU，上限 `2 × R`，超出淘汰最久未用。
4. **测量队列化**：新增行入队；每帧只处理「可见区 ± 一屏」和队列头部；删除「4 秒内全部重测」的扫描，改由内容版本触发。
5. **宽度分桶**：按 8 px 分桶，桶变化时才清空并按比例估算，不再每次 1 px 变化全清。
6. **通知合并**：同一 chat 的 `notify` 合并到下一帧，最多 60 Hz；流式 token 不再逐条重绘。

### Batch B：交互补齐

1. 新消息计数与 240 px 阈值。
2. 最新页自动补页。
3. 工作指示按 turn 保持。
4. 长粘贴 chip（需产品确认）。
5. 折叠阈值统一。
6. 离底状态按会话保存。

### Batch C：诊断与回归

1. 开发模式 HUD。
2. 合成 5000 行日志的基准脚本，纳入 `npm test` 或独立 `bench`。
3. 真实窗口验证：滚动、流式、切会话、窗口缩放。

## 六、风险与待决

- **缓存一致性**：`rows()` 同时驱动点击索引、Find、卡片测量与折叠。缓存必须把 `opened`、`findQuery`、`unfolded`、卡片签名全部纳入 key，否则会出现「点了没反应」。建议先加断言：缓存命中时，`rows()` 的纯函数结果与缓存逐项相等（测试环境跑两遍对比）。
- **虚拟列表约束**：`v_virtual_list` 要求 `sizes` 与行数同步。增量总高与 LRU 淘汰必须保证只影响未显示行，否则会触发空白保护（`main.js:465-473`）整体重置。保留该保护作为最后兜底。
- **测量精度**：去掉 4 秒重测后，markdown 延迟布局可能导致高度偏小。需要用「内容版本 + 测量稳定标记」替代定时扫描，而不是简单删除。
- **产品决策**：长粘贴要 chip 还是继续落文件；HUD 是否对用户开放；是否把 Batch A 单独发一个 PR。
- **参考代码只读**：`tmp/shepherdr` 只作为行为参考，不复制其 React/状态代码，也不修改该 checkout。

## 七、建议的 review 顺序

1. 先确认「不引入 Shepherdr 概念」的边界表（第二节末）是否完整。
2. 确认性能目标（第四节）是否就是要验收的口径。
3. 确认 Batch A 是否先单独做、单独 PR。
4. 确认长粘贴与 HUD 两个产品取舍。
