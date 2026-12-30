# Collie · Design Specification


> 规则源：`design/tokens.js` 是 Collie 几何、字阶与状态色的唯一参数源；`design/direction.md` 锁定视觉方向；本文解释结构与理由。Herdr `theme()` 是宿主颜色的外部真源。

## 0. 规则源与改动方向

- 修改参数：只改 `design/tokens.js`。
- 修改理由或组件组合：只改本文。
- 修改方向：先改 `design/direction.md`，再重新确认。
- `bin/collie-sync` 将 tokens 复制到消费它的 mods；`bin/collie-sync --check` 防止副本漂移。
- 当前状态：`DONE_WITH_CONCERNS`。行高、焦点环和宿主颜色由 Herdr 控制，Collie 不另造第二套数值。

## 1. 品牌身份

Collie 是克制、可靠的 Agent 工作台。关键词：清晰、密集、安静、可审计。禁止营销页式 hero、渐变、装饰插画、无意义卡片堆叠，以及用强调色制造虚假紧迫感。

## 2. 字体排版

- `TEXT.id = 11`：ID、时间、badge。
- `TEXT.label = 12`：次行、标签、小标题、24px 按钮。
- `TEXT.body = 13`：正文、行标题、菜单、32px 按钮与确认弹窗标题。
- `TEXT.title = 15`：页面级标题；短确认弹窗不使用它。
- 正文使用 Herdr UI 字体；diff、Terminal 与 proof 使用宿主等宽字体。
- 行高由 Herdr text layout 统一管理；Collie 不设置第二套行高。
- 标题采用 sentence case；不换行表达层级，优先截断长路径但保留完整可访问内容。

## 3. 布局

- 首屏三栏：Spaces / Agents；主 tab；右侧 Files / Inbox / Receipts。
- Spaces 与 Agents 独立滚动；Agents 跟随 active Space。
- Files 内部 Files / Changes 并列，二者共享 selectedWorktree。
- Item 默认 Detail，Terminal 与 Receipts 并列；不为 role agent 再造 Item 内嵌页面。
- 确认弹窗统一 `p(16)`、`gap(10)`、顶部左对齐；`flex_1` 将 Footer 固定在底部。
- 分隔使用 1px `theme().border`，不用额外阴影模拟层级。

## 4. 组件

- 按钮：`primary` 每个弹窗至多一个；`secondary` 承载 Cancel；`danger` 只用于破坏性的主动作；`plain` 只用于低强调导航。
- 控件高度：行内 20、普通按钮 24、弹窗与卡片动作 32。
- 圆角：控件 6、卡片与 hover 8、chat bubble 12。
- Tabs：并列、短标签、active 使用 `selected`，inactive 使用 `muted`；切换不得改变业务上下文。
- Dialog：标题、正文、错误、Footer；危险动作使用明确动词，不使用“Confirm”。
- Viewer：Receipt proof 复用统一 artifact viewer，不增加独立 Artifact 导航。
- 禁止在业务组件中复制 button、dialogFooter、worktreeTabs 或状态 badge。

## 5. 交互状态

| 状态 | 规则 |
|---|---|
| default | 可读、低强调，不主动争夺注意力 |
| hover | 仅背景变 `hover`；不移动、不放大、不弹 tooltip |
| focus | 使用 Herdr 原生焦点；键盘路径与鼠标等价 |
| active | `selected` 背景与正文色；顶层 Files 覆盖两个子 tab |
| disabled | 降低 opacity，无 pointer / hover；busy 禁止重复提交 |
| loading | 使用现有 busy 文案或 spinner，不伪造完成状态 |
| error | 在原上下文中显示具体错误，**且同一个原因只出现一处**；危险操作失败后保留弹窗 |
| saved | 写操作返回时界面已经能读到结果：检查、快照都在返回前算完，不等定时器 |
| empty | 显示真实空态，如 `No uncommitted changes`；不填充演示数据 |

## 6. 动效

- 默认无位移动画；hover、tab 与弹窗不做缩放。
- spinner 使用 `MOTION.spinner = 900ms` 周期。
- 状态变化以文本、dot、badge 表达，不用闪烁。
- 宿主提供 reduced-motion 时服从宿主；Collie 不增加持续背景动画。

## 7. 响应式

- 顶部空间充足时显示完整面板标签；窄窗口只保留图标和当前项标签。
- 长 Space、branch、path 使用 truncate；关键操作不被推出视口。
- 弹窗内容可滚动，Footer 保持可见。
- 不引入移动端断点或另一套导航；当前产品是桌面工作台。

## 8. 可访问性

- Enter 确认、Esc 取消与按钮路径一致；危险操作必须可误触恢复或明确确认。
- icon-only 按钮在支持 ARIA 的宿主表面保留可读名称。
- 状态不能只靠颜色：同时提供文本、图标或计数。
- 对比度由 Herdr 主题保证；新增语义色前必须同时验证 dark / light。
- 不用 tooltip 承载必要信息。

## 8.1 文本选择与复制

- 所有 Collie 拥有的可见文字默认可拖选；`lib/ui.js` 的 `copyable()` 默认 `selectable(true)`，页面不再按场景自己决定是否可选中。
- 拖选后的标准动作是 `Cmd+C`：静默写入系统剪贴板，不弹 toast，不依赖右键菜单，也不提供右键复制。
- 选区落在正文与控件文案上都保留可见高亮；点击/拖选结束后快捷键必须到达所属视图，不得把键盘焦点抢到 composer 或另一个 pane 而丢选区。
- 可点击控件的文案默认不可选中：hover 显示 hand cursor，单击只触发点击，不出现 caret，也不进入选择状态。
- 可点击控件上按住左键满 400ms 才进入复制状态：鼠标变 I-beam、出现文本 caret，此时继续拖动进入拖选；松手不触发原点击。
- 未满 400ms 就移动超过 8px 视为取消点击，不进入选择；长按后松手也不触发点击。
- 拖选文字不应触发整行点击；可选中任意单个字符，不按词或整块预选。
- 正文文本（Chat 正文、Detail 字段值、Receipt 正文等）不需要长按，直接拖选；所有只读文本与按钮/标签/列表项遵循同一复制规则。
- Inbox 是 layout block，不改变 Herdr 的 focused pane；任意 Inbox 左键按下必须调用 `holdKeys("tasks")`，Chat 的定时回焦在触发时必须再次检查 `keyboard.holder`，不得把焦点从 Inbox 抢回左侧 Chat/composer。
- 长按 400ms 的 `cx.notify()` 只为可点击控件触发；普通内容文本（如 Task 标题）按下与长按都不得重渲染替换当前 TextView。

## 9. Do / Don't

| 类型 | 规则 | 检查 |
|---|---|---|
| Do | 几何参数来自 tokens | `verify.mjs` 检查 tokens 被 canonical UI 消费 |
| Do | Files / Changes 共用子 tab | 检查两个 mod 都导入 `worktree-tabs.js` |
| Do | 五个确认弹窗使用 dialogFooter | 检查 imports 与调用 |
| Don't | 顶层出现独立 Changes 按钮 | 检查 collie-tabs |
| Don't | Spaces 显示 ahead / behind | 禁止 `↑${g.ahead}` 与 upstream rev-list |
| Don't | Item 回到旧的错误结构 | layout 必须为 Detail 默认且包含三个 tabs |
| Don't | 新增硬编码状态色 | canonical UI 状态色只能来自 STATUS |
| Don't | 共享副本被手改 | `bin/collie-sync --check` 必须全绿 |
| Don't | 写操作等定时器才反映结果 | `test/settings-write.test.ts`：写 token 后不 sleep 立刻读快照，check 必须已在 |
| Don't | 局部更新覆盖整个对象 | `test/settings-write.test.ts`：只写 `api_base_url`，`token_ref` 必须还在 |
| Don't | 同一个原因显示在两处 | **人工检查**：页面文本快照基线尚未建立 |
| Don't | 可编辑字段没有 `on("change")` | **人工检查**：`rg 'InputState.new'` 逐个核对 |
| Don't | 跑着早于已安装代码的 service 却当作新行为验证 | `collie doctor` 报 `running service predates the installed code` |

## 10. 参考源

- 当前安装 UI 的 Spaces / Agents、Files / Changes、Inbox / Item、弹窗截图。
- `lib/ui.js`、`lib/worktree-tabs.js`、`layouts/collie.json`。
- Herdr 原生 Agents、Changes、Terminal、artifact viewer。
- 状态色数值沿用现有 Shepherdr light / dark 语义，不新增品牌色。

## 11. 验证

```bash
node design/verify.mjs
./bin/collie-sync --check
bun test test/settings-write.test.ts
herdr-app check mods/collie-tabs
herdr-app check mods/collie-files
herdr-app check mods/collie-changes
```

通过条件：verify 零失败；共享副本无漂移；GPUI 无模块错误；实际 UI 中 Files / Changes、Spaces / Agents 和确认弹窗与本规范一致。行高、ARIA 和 reduced-motion 的宿主行为属于人工检查项。

## 12. 图像风格 / 类型

不适用。Collie 当前没有摄影、插画、封面或生成式图像需求；图标仅使用 Herdr 风格线型 SVG，图表不承担装饰职责。
