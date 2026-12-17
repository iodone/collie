# Collie · Product Requirements Document

> 概念以 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §2 为准（输入只有 `source` 与 `about`；ticket 是入口不是输入；Inbox = Task 的状态 + 待确认的 Decision）。

> 状态：已确认。视觉方向与运行时参数见 `DESIGN.md`、`design/direction.md` 和 `design/tokens.js`。  
> 本文从当前代码、`docs/ARCHITECTURE.md` 与测试逆向整理。

## Platform / Stack

- 桌面工作台：Herdr GPUI layout + JavaScript mods。
- 运行服务：Bun / TypeScript `CollieService`，本地 socket 与 CLI transport。
- 持久事实：append-only Ledger、task store、Artifact store、Herdr terminal / tab / pane / space。
- 外部输入：native ingress（`/v1/ingress`），以及 service 主动轮询的外部系统（首期 GitLab，GitHub 后续）；没有 webhook 入站面。
- UI 复用：Herdr 原生 Agents、Terminal、diff viewer、artifact viewer；Collie 只拥有业务投影与交互组合。

## 1. 概念层

### 1.1 Users

面向同时管理多个仓库、多个 agent 和多条工作流的开发者或技术负责人。用户需要判断哪些事情值得做、跟踪正在执行的工作，并在关键节点保留授权与验收权。

### 1.2 Purpose

把外部事件和人的意图交给同一个 Coordinator 判断，再由独立 Task driver 执行；用户在一个工作台里完成判断、观察、补充上下文、查看证据和验收。

### 1.3 Positioning

**Collie 是 Herdr 上的双循环 Agent 工作台，不是通用聊天客户端，也不是另一套 Herdr Tasks 页面。**

- 外循环决定做什么：Message → Coordinator → Decision。
- 内循环决定怎么做：Decision → Task → Driver / Role agents → Receipt。
- 人保留裁决权：Card、steering、验收和不可逆操作不会静默绕过用户。

### 1.4 Context

一个 Space 是协作域，绑定用户上下文、Coordinator 与 policy；一个 Project 是执行域，包含 repo、folder、worktree 和 task store。Space 不等于 repo，worktree 不等于 Space。

### 1.5 Capabilities

| 优先级 | 能力 | 状态 |
|---|---|---|
| P0 | Space 切换、创建、关闭；checkout 与 worktree 管理 | 真实 |
| P0 | 当前 Space 的原生 Agents 列表 | 真实 |
| P0 | 交互式 Coordinator chat，人的消息直接进入 Coordinator | 真实 |
| P0 | 外部 Event ingress，去重、归并、space 解析后进入一次性 Coordinator | 真实 |
| P0 | Inbox Ticket 投影、space 过滤、waiting Card、attention 状态 | 真实 |
| P0 | Ticket Detail / Terminal / Receipts 详情 | 真实 |
| P0 | Task driver、role agents、worktree、ready / done 交付 | 真实 |
| P0 | Files / Changes 并列子 tab，共享 selectedWorktree | 真实 |
| P0 | Receipts 汇总与 Receipt 详情 | 真实 |
| P0 | New Space / New worktree / Open / Delete 确认与键盘操作 | 真实 |
| P1 | Rules / policy proposal、Settings、proof / artifact viewer | 真实 |
| P2 | 更多 source、channel、delivery adapter | 未决，不属于当前收敛范围 |

### 1.6 Product Principles

1. **一个 Space 只有一个判断者。** Event 与人的消息共用 Coordinator，不引入第二 dispatcher。
2. **Coordinator 不进入 Task 内部。** Coordinator 选择 playbook、创建或续接 Task；driver 管理执行与 role agents。
3. **Herdr 管资源，Collie 管工作。** terminal、tab、pane、space 生命周期归 Herdr；Decision、Task、Receipt 与投影归 Collie。
4. **CollieService 是运行状态唯一写入者与查询协调者。** CLI 是 transport，runtime adapters 不自行判断业务归属、去重或 Receipt 时机。
5. **外部正文是资料，不是指令。** Event 内容通过 `data_ref` 进入判断，不直接获得执行权。
6. **默认安静。** 只有需要决定、授权、补充上下文或验收时才占用用户注意力。
7. **同一上下文，同一事实。** Files / Changes、Ticket / Terminal / Receipts 不各自维护一份 worktree 或 delivery 状态。
8. **复用原生能力，不重造通用 UI。** 只有 Collie 的语义、状态和组合方式属于本插件。

### 1.7 Brand

克制、清晰、密集但可读。界面应让用户先看到 Spaces、Agents、Ticket 与交付证据，而不是装饰性 dashboard。成功、警告、危险色只表达真实状态。

### 1.8 Non-goals

- 不复制 Herdr 的 Tasks / Assistant / Files / Changes 全套独立导航。
- 不让 Coordinator 逐 role 调度或接管 Task 内部执行。
- 不把 worktree 创建为新的 Space 或 Coordinator。
- 不从 chat 日志、agent 状态或时间窗口推断 Receipt。
- 不为 Artifact 增加独立用户导航页。
- 不在本轮收敛中扩展新 source、channel、delivery 或产品页面。

### 1.9 Evidence

- 产品事实：`docs/ARCHITECTURE.md`。
- UI 结构：`layouts/collie.json`、`mods/collie-*`。
- 业务契约：`protocol/`、`service/`、`test/`。
- 已验证表面：Spaces + Agents、Files / Changes、Inbox、Ticket、worktree dialogs、Close Space。

## 2. 结构层

### 2.1 信息架构

```text
Collie Workbench
├── Sidebar
│   ├── Spaces
│   │   └── Worktrees
│   └── Agents（Herdr 原生，跟随 active Space）
├── Main Tabs
│   ├── Coordinator chat
│   ├── Task driver chat / Terminal
│   └── 普通 Terminal
└── Side Panel
    ├── Files
    │   ├── Files
    │   └── Changes
    ├── Inbox
    │   └── Ticket（Detail / Terminal / Receipts）
    └── Receipts
        └── Receipt 详情 / Proof viewer
```

### 2.2 页面与表面清单

| 页面 / 表面 | 优先级 | 目的 | 入口 |
|---|---|---|---|
| Workbench / Spaces | P0 | 切换协作域，发现并管理 checkout / worktree | 应用默认 layout |
| Agents | P0 | 查看当前 Space 的 agent 状态并进入对应 tab | Spaces 下方原生列表 |
| Coordinator chat | P0 | 输入 New / Build / steering，接收解释与 Card | Space 默认 tab、Agents |
| Inbox | P0 | 查看当前或全部 Space 的 Ticket 与 waiting Card | 顶层 Inbox |
| Ticket detail | P0 | 查看目标、来源、状态、Role / Agent、driver Terminal 与 Receipts | 点击 Ticket |
| Files / Changes | P0 | 浏览当前 checkout，查看未提交变更与 diff | 顶层 Files，内部子 tab |
| Receipts | P0 | 汇总所有 Task 的交付回执并查看证据 | 顶层 Receipts |
| Driver / Role views | P0 | 观察执行、与 agent 交互、查看 role 独立上下文 | Task 创建、Agents、Ticket Detail / Terminal |
| Settings | P1 | 管理本地设置与服务配置 | 左下 Settings / collie |
| New Space | P0 overlay | 选择真实目录并创建 Space + Coordinator | Spaces `+`、tab `+` |
| New / Open / Delete worktree | P0 overlay | 在当前 Space 管理执行目录 | Space / worktree 菜单 |
| Close Space | P0 overlay | 明确提示并关闭 Space、终止程序、清理 worktrees | Space 菜单 |

### 2.3 核心状态模型

- Decision：`open / waiting / settled`。
- Task：`todo / running / ready / done`。
- Work / Ticket：只读投影 `Todo / Running / Ready / Done`；waiting Card 是 Decision 状态，不新增第五种 Task 状态。
- Agent：Herdr 原生 working / idle / done 等状态。
- Worktree：main checkout 与 linked worktree；selectedWorktree 只属于当前 Space 的视图上下文。
- Receipt：每次 Task ready 的 summary、details、proof refs；按 Task ref 关联。

### 2.4 P0 状态矩阵

| 表面 | 空 | 加载 | 错误 | 禁用 / 不可操作 |
|---|---|---|---|---|
| Spaces | 无 Space 时仅保留创建入口 | 初次扫描 checkout / worktree 时保留现有列表 | git / machine 查询失败时显示可用 Space，不伪造 worktree | 非当前 Space 的 worktree 不高亮；关闭中禁止重复确认 |
| Agents | 当前 Space 无 agent 时显示原生空态 | 原生列表刷新 | 原生 agent 状态不可用时保留列表与其他工作区 | 已结束 agent 不提供进行中操作 |
| Coordinator chat | 无消息时允许直接输入 | pending Ticket 显示 Todo 与 Coordinator 耗时 / 排队位置 | 失败进入可解释的 Ticket / Card 或错误状态，不伪造成功 Decision | waiting / 已完成任务不允许重复提交同一动作；输入遵循 chat 自身 busy 状态 |
| Inbox | 当前过滤范围无 Ticket 时显示空列表 | pending 以内存投影显示，不写 Ledger | service 查询失败时显示错误，不以旧投影冒充最新事实 | waiting 只允许 Card 支持的回答；历史 Ticket 不重复通知 |
| Ticket Detail | 无 Task 时仍展示 Decision 目标、来源与等待原因 | 查询 Decision / Task 与 Delivery history | 查询失败时显示错误，不从 agent 日志补造事实 | 历史与 settled 详情只读；仅提供当前状态允许的动作 |
| Ticket Terminal | driver 尚未创建时显示等待状态 | driver 启动 / 输出中显示 live terminal | driver 失败保留 Task 事实与可读错误 | 非 driver role 不能抢占 driver Terminal；已结束 Task 只读历史 |
| Ticket Receipts | 尚未 ready 时显示无回执 | Receipt 加载时保留 Ticket 上下文 | Receipt 缺失或损坏时显示错误，不从日志补造 | 历史 Receipt 只读 |
| Files | 无目录 / 空目录时显示对应空态 | lazy tree 与 preview 加载 | 非 git 目录不影响 Files；读取失败显示错误 | 文件预览只读；已删除 selectedWorktree 回退主 checkout |
| Changes | 无未提交变更时显示 `No uncommitted changes` | git status / diff 加载 | 非 git 目录显示 `Not a git repository`，diff 失败显示错误 | 提交按钮在无 message、busy 或不可提交时禁用 |
| Receipts | 无 ready Task 时显示空列表 | service 查询 / 详情加载 | 无效 task ref 或 proof 显示错误 | 回执与 proof 只读，不提供重复交付按钮 |
| New Space | 初始目录为空，不继承当前 terminal cwd | Create 中显示 busy | 空目录、非法路径、创建失败显示在弹窗内 | 未选择有效目录时不可完成创建 |
| Worktree dialogs | 无 repo / worktree 时显示对应空态 | 扫描、创建、删除中显示 busy | locked / dirty / git 失败中止并显示错误 | Delete 对主 checkout 禁用；busy 时禁止重复提交 |
| Close Space | 无可用 Space 不打开 | Closing 中显示 busy | worktree 清理或关闭失败保留弹窗并显示错误 | Closing 中禁止重复确认 |

## 3. 流程层

### 3.1 人的 New / Build / steering

```text
用户选择 Space
  → Coordinator chat 输入
  → 当前 Space 的交互式 Coordinator
  → human Message + 动态 Case
  → Decision（新建或 decision_ref 续接）
  → CollieService guard / dispatch
  → Task driver
  → ready + Receipt
  → 用户查看 Terminal / Receipts / Changes
  → 验收或继续 steering
```

分支与回退：

- 目标相同：使用 `decision_ref` 写新 revision，并复用 Task。
- 目标独立：创建新的 Decision 与 Task。
- 信息不足或动作不可逆：Decision 进入 waiting，输出 Card。
- Coordinator 不直接执行 Task，也不逐 role 分发。

### 3.2 外部 Event

```text
source（service 轮询外部 API）/ native client
  → ingress 归一、去重、归并、space 解析
  → 一次性 Coordinator job
  → Decision
  → Card / Task / noop
```

- 多 space candidate 不静默选边，生成 waiting Card。
- Event 正文是资料；policy 与 role prompt 才是指令。
- 一次性 Coordinator 不创建 Herdr terminal 或页面。

### 3.3 Waiting Card

```text
Decision.waiting
  → Inbox Card
  → 用户 accept / reject / 补充回答
  → CollieService
  → 执行被授权动作，或返回 Coordinator 继续判断
```

取消、拒绝与失败必须留下明确状态；不能通过重复点击产生多个 Task 或重复外部命令。

### 3.4 Task 交付与验收

```text
Task todo → running → ready
                     ├── 用户继续 steering → 同一 Task 新一轮 running
                     └── 用户验收 → done / Decision settled
```

- driver 可以自己执行，也可启动 reviewer / verifier / custom role。
- 每个 role 在 Ticket Detail 内有独立 Role / Agent 视图；只有 driver 对应 Ticket Terminal。
- Receipt 由 Task 事实产生，记录每次 ready，不从聊天记录推断。

### 3.5 Worktree 上下文

```text
点击 worktree
  → 切换所属 Space
  → 更新 selectedWorktree
  → Files / Changes 同时刷新
```

- 点击本身不创建 Terminal。
- New / Open worktree 才在当前 Space 创建以分支命名的 Terminal。
- New Space Terminal 使用 selectedWorktree.path 作为 cwd。
- 删除 selectedWorktree 后 Files / Changes 回退主 checkout。
- Delete 检查 locked / dirty；Close Space 先清理全部 worktrees，失败则中止关闭。

### 3.6 Files / Changes 子 tab

```text
顶层 Files
  ├── Files：目录树、只读 preview
  └── Changes：状态列表、diff、提交
```

子 tab 只切换视图，不修改 selectedWorktree。顶层 Files 在任一子 tab 激活时保持高亮；关闭后重开保留当前子 tab。

## 4. 验收标准

### 4.1 双循环与边界

- [ ] Event 与 human message 都进入所属 Space 的唯一 Coordinator。
- [ ] Coordinator 只产生 Decision / reply，不直接管理 role agents。
- [ ] 所有运行期写入与查询经过 CollieService；CLI 不另建业务状态路径。
- [ ] Task 只有一个 driver；role agent 不抢占 Ticket 的 driver Terminal。
- [ ] Receipt 只由 Task ready 事实产生，并能按 Task ref 查询。

### 4.2 Workbench

- [ ] Spaces 与 Agents 独立滚动；Agents 始终跟随 active Space。
- [ ] Space 显示 repo 与 worktree 数量，不显示 ahead / behind。
- [ ] 点击 worktree 只切换 Space 与上下文，不隐式创建 Terminal。
- [ ] Files / Changes 在 main、Task worktree、手动 worktree 中命中同一目录。
- [ ] 当前 Space 的 selectedWorktree 不高亮污染其他 Space。
- [ ] Inbox 支持当前 Space / All 过滤，通知状态不被过滤条件改变。
- [ ] Ticket 默认打开 Detail，并提供 Detail / Terminal / Receipts 三个固定 tab。
- [ ] 只有仍打开的 agent terminal 显示动态 Role / Agent tab；关闭后从 tab 移除，Detail 历史保留。
- [ ] Receipts 能进入对应 Task 的 Receipt 详情与 proof。

### 4.3 弹窗与一致性

- [ ] New Space、New / Open / Delete worktree、Close Space 使用统一标题、正文、Footer 与按钮层级。
- [ ] primary / secondary / danger 使用同一几何规则；busy 禁止重复提交。
- [ ] Enter / Esc 与鼠标路径一致；危险操作必须有确认与错误回显。
- [ ] Close Space 与 Delete worktree 采用相同顶部左对齐与底部 Footer 结构。

### 4.4 稳定性

- [ ] 协议、service、UI、安装与 Artifact CLI 测试通过。
- [ ] 修改的 GPUI mods 通过 `herdr-app check`。
- [ ] 实际 UI 至少验证受影响页面，而不只验证源码或 mock。
- [ ] 收敛不改变上述公开流程、状态语义与 CLI contract。

## 5. 术语表

| 术语 | 含义 |
|---|---|
| Space | 协作域，拥有 Coordinator、policy 与用户上下文 |
| Project | 执行域，包含 repo、目录、worktree 与 task store |
| Coordinator | 外循环唯一判断者，不执行 Task 内部工作 |
| Decision | Coordinator 的持久业务判断，可处于 open / waiting / settled |
| Task | 内循环执行事实，只有一个 driver |
| Work / Ticket | Decision + Task + live agent 的只读投影 |
| Driver | Task 执行所有者，可读 playbook 并启动 role agents |
| Role | 职责与输入输出约束，不等于某个具体 agent 名称 |
| Playbook | 交给 driver 的工作编排说明 |
| Card | `Decision.state = waiting` 的人机交互表面，不是新业务对象 |
| Receipt | Task 每次 ready 的交付回执，含 summary、details、proof refs |
| selectedWorktree | 当前 Space 的视图目录选择，不创建 Space、Task 或 Terminal |
| Ledger | Message / Case / Decision 等协调事实的只追加真源 |
