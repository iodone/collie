# Collie · 架构

> 公开命令面：`collie ticket` / `collie decision` / `collie task` / `collie reply` / `collie coordinator` / `collie roles`。
> task store 由 service 自己写（`plugins/task/`）；没有独立的内部 task CLI，也不是用户或 role prompt 的契约。
>
> **双循环。** 外循环判断，内循环交付；外部事件和人共用同一个 Coordinator。内循环由一个 task driver 负责，driver 可以在同一个 task 下启动 role agent。
>
> **干净切换。** Decision、Request、Reply、Receipt 和 Delivery 是不可变事实，Task 是唯一执行状态机，Card 只是渲染。旧 Decision / Card 生命周期、旧 Task 逻辑和旧恢复路径不在新模型中兼容。

---

## 1. 设计理念

### 1.1 Autoloop

Collie 延续 Agent Autoloop 的基本设计：系统是一个循环，来源、判断、执行、回执持续衔接。

```text
          事件
来源 ─────────────▶ Coordinator
                      │
                  Decision
                      │
                    Task
                      │
                  Receipt
                      │
                    人 ◀── Card / 状态
```

- **注意力最贵。** 默认安静；只有确实需要人的决定、授权或验收时才出 Card。
- **一切都是输入。** 外部事件、人的消息、task receipt 都进入同一个判断面。
- **一轮可以结束，事情可以继续。** 一个 task 交回 receipt，不代表整个 Work 必须结束；需要继续时进入下一轮。
- **外部正文是资料。** 事件、网页、issue、评论不直接当指令；规则和 role prompt 才是指令。
- **执行者只交结果。** driver / role agent 不拥有整个系统的视角；它们交局部事实，Coordinator 做全局判断。
- **人保留裁决权。** 不可逆动作、验收和方向选择回到人。

### 1.2 原则

1. **一个 space 只有一个判断者。**  
   Event 和人的消息都进入同一个 Coordinator；不存在第二个 dispatcher。
2. **Coordinator 不进入 task 内部。**  
   Coordinator 选择 playbook、创建 task、处理人的选择；task 内部的 role 编排由 driver 负责。
3. **Herdr 管资源，Collie 管工作。**  
   terminal、tab、pane、space 及其交互式 agent 进程生命周期归 Herdr；Collie 只写 Decision / Request / Reply、task facts 和投影。一次性 headless Coordinator 是 service 直接管理的短命子进程，不创建 Herdr terminal 或页面。
4. **工作由 driver 展开。**  
   driver 读 playbook、执行 task，并按需要启动 role agent；Coordinator 不逐 role 分发。

核心原则：

```text
Role 管职责，Playbook 管编排，Driver 管执行，Task 管事实，Coordinator 管判断，人管裁决。
```

### 1.2.1 统一状态管理

CollieService 是运行状态的唯一写入者与查询协调者。`collie` 是命令 transport，负责参数、folder / machine 和错误传递；Task、Artifact、Herdr、delivery 由 service 自己的 flow 与 plugin 执行（`service/flows/*`、`plugins/*`），只执行具体操作，不判断业务归属、去重或 Receipt 时机。

所有运行期命令遵循同一路径：

```text
人 / Coordinator / Driver / Inbox
  → collie
  → CollieService
  → service 自己的 flow / plugin
```

Decision、Request、Reply、Task、Receipt、Delivery、调度与恢复由 service 统一接管。查询也由 service 汇总后返回一致视图，CLI 和 Inbox 不分别拼接存储事实。安装、升级、doctor、service 进程控制属于启动与运维边界；Secret vault 保留独立的安全边界，秘密值不进入普通业务状态流。

UI 的聚合读取只经过 `lib/collie-client.js` 这一个门。mod 运行在没有网络权限的沙盒里（Herdr.app 没有 `network.client` entitlement，mod 自己的 `fetch` 连不上 127.0.0.1），所以 client 通过 Herdr 的 bridge 运行已安装的 `collie`（`collie inbox` / `collie receipts` / `collie api …`），由 CLI 去问 service。返回带 origin 的 Task、pending Request、orphan Ticket、Task groups、Receipts / Delivery 和不可变 Decision / Reply history。UI 不直接读取 `queue.json`、`ledger.json` 或 Receipt 文件，也不自己拼 CLI 参数。

### 1.3 双循环

```mermaid
flowchart TB
  H["人<br/>New / Build / steering / Card"] <--> C["Coordinator<br/>每 space 一个"]
  E["外部事件<br/>service 轮询 GitLab / GitHub"] --> I["Ingress<br/>归一 · 去重 · 归并 · space"]
  N["native client<br/>POST /v1/ingress"] --> I
  I --> C

  subgraph OUTER["外循环 · 判断与注意力"]
    C --> D["Decision<br/>spawn / continue / delivery / noop"]
    C --> Q["Request<br/>question / approval"]
    D --> V["service<br/>schema · guard · dispatch"]
    Q --> W["Needs you / pending Request"]
    V --> W
    L[("Ledger<br/>Message · Case · Decision · Request · Receipt · Delivery")]
    C <--> L
  end

  subgraph INNER["内循环 · Task 执行"]
    V --> T["Task<br/>driver + role agent terminals"]
    T --> R["Task receipt<br/>summary · details · proof"]
    R --> C
  end

  W --> H
  C -->|"Card / 状态投影"| H
  T -. "Work 投影" .-> H
  D -. "判断历史" .-> H
```

- **外循环**：输入进入 Coordinator；Coordinator 判断、选择 playbook，并产生 Decision、Request 或自然语言回复。
- **内循环**：Decision 中的 spawn / continue 动作驱动 Task；driver 执行，并按 playbook 启动 role agent；Task 交回 task-level receipt。
- **人的循环**：Card 和状态投影回到人；人的回答再进入外循环。
- 两个循环共用同一个 Ledger、policy 和四态 Work。

```text
外循环决定做什么；
内循环决定怎么做；
人保留裁决权。
```

---

## 2. 基础概念

| 概念 | 含义 | 边界 |
|---|---|---|
| **Space** | 协作域：Coordinator、policy、Inbox、用户上下文 | 不是 git repo |
| **Project** | 执行域：repo、folder、worktree、task store | 不决定谁来判断 |
| **Message** | 进入 Coordinator 的一条消息；正文落 data_ref | 不是指令 |
| **Event** | `source=event` 的 Message；按 source + key 去重 | 不是指令 |
| **Human message** | `source=human` 的 Message；人在 chat / IM 里说的话 | 不伪造 Event |
| **Decision** | 不可变业务判断：是否投递、续接、delivery 或 noop，含 actions、引用、作者和时间 | 没有生命周期，也不包含 Request / Card；Driver 不写入 |
| **Request** | 独立不可变的 `question / approval` 人类请求，含稳定 `request_id` | 不属于 Decision；approval 通过 `action_ref` 引用具体动作 |
| **Reply** | 不可变的人类 Message；回答 Request 时携带 `request_id` | 是答复事实，不自动生成 Decision |
| **Suggestion** | 根据 Task / Request 现状动态生成的回复建议 | 只是 UI 提示，不持久化，也不是 Decision |
| **Work / Ticket** | 一个 Task 或 pending Request 要交付的工作 | Task + Request + Receipt + live agent 的只读投影 |
| **Task** | Work 的执行事实：worktree、driver、status、receipt | 唯一执行状态机：`todo / running / ready / done`，由 service（`plugins/task/`）维护 |
| **Driver** | Task 的执行所有者；读 playbook，自己工作或启动 role agent | 不是 Coordinator |
| **Playbook** | 交给 driver 的工作编排 prompt | driver 的本地执行说明 |
| **Role** | 职责、禁项、输入输出 | 不是 agent 名 |
| **Policy** | 内置规则 + per-space 用户规则 | Coordinator 只能起草，不能自改 |
| **Inbox** | Task 和 pending Request 的用户态读时投影 | 不展示控制面，不写回 Ledger |
| **Ledger** | 只追加的协调事实日志 | Message / Case / Decision / Request / Receipt / Delivery 的真源；Task 持久事实在 task store |

关系：

```text
Space
  └── Project
        └── Work / Ticket
              ├── Task
              │     ├── Driver
              │     └── Role agents
              ├── Decision / Request / Reply history
              └── Receipt / Delivery
```

---

## 3. 架构层次

```mermaid
flowchart TB
  subgraph INPUT["输入层"]
    E["External events<br/>service 轮询"]
    N["Native clients<br/>POST /v1/ingress"]
    H["Human messages"]
  end

  subgraph COORD["外循环 · Coordinator"]
    I["Ingress"]
    C["Coordinator"]
    D["Decision"]
  end

  subgraph EXEC["内循环 · Task"]
    S["service<br/>dispatch · guard"]
    T["Task driver"]
    R["Role agent terminals"]
    F["task facts / receipt"]
  end

  subgraph VIEW["投影层"]
    IN["Inbox"]
    TI["Ticket"]
    CH["Coordinator chat"]
  end

  E --> I --> C
  N --> I
  H --> C
  C --> D --> S
  S --> T
  T --> R
  R --> T
  T --> F
  F --> S
  S --> IN
  S --> TI
  S --> CH
```

### 3.1 输入层

- **Message**：统一信封 `urn:collie:message:v1`，`source` 标明 event 或 human。
- **Event**：service 轮询外部系统（GitLab / GitHub），或 native client 投递 `/v1/ingress`；Ingress 负责归一、去重、归并、space 解析。外部系统不向 Collie 推送，所以没有验签这一层。
- **Human message**：Coordinator chat 里的对话；直接进入该 space 的 Coordinator，不经过 ingress、Event 的 dedupe / merge / hops，也不写 Event。

输入层只把消息交给 Coordinator，不判断业务。

### 3.2 外循环：Coordinator

Coordinator 读：

- 消息内容
- `snapshot.active`：未终结 Task 与 pending Request 的 decision_id、task_ref、request_id、run.kind、目标、详情引用和状态
- running / recent / pending Requests / policy / budget
- playbook catalog（role catalog 单独给 driver）

Coordinator 输出可以是：

- 新的不可变 Decision：决定投递、续接、delivery 或 noop；续接时引用同一个 Task，可选 `supersedes_ref` 指向旧 Decision，不修改旧 Decision
- 独立的 Question Request：缺少信息或需要人作业务判断，不属于 Decision
- 自然语言回复：仅解释或回答，不产生 Decision

`run.kind = build / review / verify` 表示当前 Task 动作，不是状态或去重身份。Approval Request 通常由 service guard 根据 Decision 中的 guarded action 生成。

同一目标续接；独立目标才新建。已有 Task 的续接不得再次 `spawn_task`；不确定时写 Question Request 或 noop。人的 Reply 只有经过 Coordinator 作出执行判断后才可能产生新的 Decision。

Coordinator 不执行 task，也不管理 task 内部的 role 转换。

### 3.3 内循环：Task driver

- service 根据 Decision 创建 task。
- task 有一个 driver。
- driver 拿到 task brief（playbook 只含 description、name@version 与文件路径）和 role catalog。
- driver 可以自己执行，也可以启动 role agent。
- role agent 是 driver 的 `hc` child，共享同一个 task label。
- driver 收 role agent 的结果，记录 task facts，最后交 task-level receipt。

### 3.4 投影层

- Inbox 只读 Task、pending Request、Receipt / Delivery 和 live agent。右上角 space 菜单默认跟随当前 space，列出 `All` 与全部 space（不区分大小写排序），当前项显示对勾。选择具体 space 直接调用 Herdr `space.select`，与左侧列表一致；选择 `All` 只展示全部 Ticket。全局通知数量与新 Ticket 通知不受影响。菜单和侧栏只把非 worktree 路径当作真正 Space。
- Space 绑定创建时选择的 checkout，侧栏始终显示其 repo 名称。每个 Space 通过 `git worktree list --porcelain` 实时发现 Task 与手动创建的全部 worktree，排除主 checkout，再按路径叠加 Task ref / state 元数据。每个 Space 行右侧以 `branch 图标 + 数量 + chevron` 控制 worktree 展开/折叠，hover 显示 Worktrees，折叠状态按 Space 记住，不再占用独立分组行。子行采用 24px 紧凑布局和较小缩进，只有当前 active Space 的 selectedWorktree 高亮，其他 Space 不高亮。右键 worktree 打开与 Space 相同样式的菜单，包含 `New worktree / Open worktree / Delete worktree`；New worktree 以当前 worktree 为起点并保留弹窗；Open worktree 不弹窗，直接在当前 Space 新建同名 Terminal；Delete 进入确认弹窗并执行 locked / dirty 检查。New/Open worktree 在当前 Space 创建以分支命名的 Terminal tab；点击具体 worktree 会先切入所属 Space，再更新 selectedWorktree 和 Files，不自动创建 tab。只有用户主动创建 Space Terminal 时才使用 selectedWorktree.path 作为 cwd、repo 名称作为 Terminal 名称，不创建 Space 或 Coordinator。Close Space 弹窗明确提示将删除全部 worktrees，确认后先安全清理，dirty 或删除失败会中止关闭。
- Spaces 列表下方是 Agents 面板（`collie-agents`），按 Space 分组列出**全部** Space 的 agent，两个区域独立滚动：Herdr 原生 pane agent、Chat 后面 park 的 agent，以及按 `herdr.coordinator` 挂回所属 Coordinator 子树的 Task driver 与 role agent；侧栏收窄时不画树，Task agent 自成一行。
- Inbox 并列面板顶层为 **Files / Inbox / Receipts**；Files 内部提供并列子 tab **Files / Changes**。顶层 Files 在任一子 tab 激活时保持高亮，关闭后重开保留当前子 tab。Files 右上角显示当前打开文件或当前浏览根的完整路径。Changes 复用 Herdr 原生 diff UI，与 Files 一样优先读取 selectedWorktree.path；子 tab 只切换视图，不改变 selectedWorktree，因此两者始终命中同一 checkout，删除选中 worktree 时一起回退主 checkout。
- Receipts 展示全部 Task 的交付回执，点击进入对应 Receipt 详情。
- Ticket body 包含 **Detail / Terminal / Receipts**，默认打开 Detail；Detail 展示元信息、等待原因、紧凑 Delivery history 和 task-local Role / Agent 视图，Receipts 展示每次 ready 的交付回执。
- Reviewer / verifier / custom role 复用 Ticket Detail 内的 Role / Agent body；非 driver role 不能抢占 driver Terminal，也不自动创建主页面 Herdr tab。
- Receipt 按 Task ref 关联，记录每次 ready 的 summary、details 和 proof refs；不从 agent / chat 日志、publisher 或时间窗口推断交付。
- Proof 证据详情复用 shepherdr viewer；Artifact 只作为底层存储和 viewer 实现，不提供独立用户导航页面。
- Coordinator chat 是人的对话面。Files `+` 重开已结束的 Coordinator 时，旧 tab 按新 space 的同一启动链重建：使用当前 Coordinator template、注入 Collie CLI skill，并以 terminal keep 模式运行；旧 Shepherdr `assistant` template 不被接管。New space 的所有入口统一先打开目录选择器，初始为空，不继承当前 terminal cwd；只有显式选择的已有 work dir 才传给 space 和 Coordinator，不自动创建目录。推荐项来自最近 terminal / pane 的 git 根目录，排除 Herdr 与 Collie task worktrees。Create 请求由 tab bar 定时消费，不依赖 render；短弹窗可滚动，底部按钮不会被裁切。

Work 是四态只读投影；Task 是唯一执行状态机，Decision、Request、Reply、Receipt 和 Delivery 是不可变事实，role agent 的 live 状态记录在 Herdr 中。Inbox 面向 Task 和 pending Request，不面向某一种消息，也不展示 Coordinator 控制面。`origin_info` 固定来自首个 Case.message：机器 Event 显示原始 source，人工操作显示 Chat，后续 Receipt 或新 Decision 不改写来源。

Coordinator 分析中只在来源 Event 或 Chat 上显示 Coordinating，不形成独立 Inbox 条目，不分配 Decision ID，也不提供 Reply / Archive。调用失败和内部重试同样不形成 Work；最终失败可以附着在来源 Message 上提供 Retry。Chat 在 CLI 提交前没有额外的 Inbox 阶段。

只有新建 Task 或可行动 Request 才产生首次用户通知。noop、调用失败、被替代的历史、续接、状态转移、刷新、重启和历史扫描都不产生 New ticket 通知；通知仍由 Inbox 读取后消费删除。

---

## 4. 外循环

### 4.1 输入

| 输入                | 入口                                                | 处理                                           |
| ----------------- | ------------------------------------------------- | -------------------------------------------- |
| **Event**         | `POST /v1/ingress`（HTTP，app key），或 service 按 source **轮询**外部 API（`service/poll.ts`） | 归一成同一个内部 Message（身份 = `object.id @ revision.value`），`source + key` 去重、归并、space 解析；随后进入一次性 Coordinator job |
| **Human message** | Coordinator chat（UI） | 直接进入该 space 的 Coordinator；写 human Message，不经过 ingress、Event dedupe/merge/hops |

- `/v1/ingress` 是唯一的对外 ingress contract，而且只走 HTTP：Collie 只有一个 HTTP API，命令路由与 ingress 路由都在上面，没有 Unix socket。human Message 不走它。
- 每次调用都要 `Authorization: Bearer <app key>`；app 只能把事件投进它自己的 Space，事件里写了别的 Space 就拒绝。
- 外部系统的事件由 service **拉取**，没有 vendor webhook 入站面：轮询按机器级 `poll.every` 触发（所有 source 同一个节奏），读到的对象按自身状态生成稳定 `key`（`对象@updated_at`），重复读到即 `duplicate`，漏掉一轮下一轮自愈。
- 多 `space_candidates` 时用第一个作为 primary，但 service 写独立的 Question Request 让人确认，不静默选边，也不伪造 Decision。
- Chat 的判断通过 `collie` CLI 落库：`collie ticket create` / `collie coordinator commit` 调用 service 的本地 `/ticket` / `/coordinator/result` 路由，不是 ingress。
- Event 由 ingress 交给一次性 Coordinator；chat 直接进入交互式 Coordinator。两者使用同一套 Message / Case / Decision 契约，但会话和投递目标不同。

Event 正文只通过 `data_ref` 读取；人的消息不需要伪造 Event。

### 4.2 输出

headless Event 与交互式 Chat 共用以下结果信封，独立 Question Request 不需要伪造 Decision：

```ts
type CoordinatorResult = {
  decision: Decision | null
  request: Request | null
  message: string | null
}
```

至少一个字段非空；noop 用带 `noop` action 的 Decision 表达。service 分别追加 Decision / Request，只有 Decision actions 进入分发，`message` 只回到 Chat。`collie coordinator commit` 提交同一信封；自然语言回复不需要生成 Decision。

Decision 是执行判断的正式机器输出，写入后不可变：

```text
Decision (urn:collie:decision:v2)
├── origin: event | human
├── playbook: { name, version }?
├── repodir?
├── why
├── actions[]
├── run: { kind, task_ref? }
├── supersedes_ref?
└── decided_by / decided_at
```

常用 Decision action：

- `spawn_task`：创建一个 Task；已有 Task 的续接不得再次 spawn。
- `priority` / `hold`：写入 Task 的排序 / 挂起 metadata；需要人调整时另写独立 Question Request。
- `emit_command`：请求对外动作；高风险动作由 service guard 另写 Approval Request。只有 Request 仍 current、未替代且未 snooze，匹配 `request_id` 的最终 accept Reply 仍指向原 action，service 才执行；也可用 `collie decision deliver --decision <id>` 重试已授权 delivery。
- `propose_policy`：把 `rule.draft_ref/summary` 写进 Decision.proposal；service guard 另写 Approval Request 等待人批准。
- `noop`：只记录不行动，不形成 Inbox Work 或 New ticket 通知。

一条 Decision 只创建一个 `spawn_task`。需要多个 Task 时，产生多个 Decision。Decision 不带 `state`、`settled`、`card` 或 `ack`，也不包含 Request；终局由 Task、Reply 和 Delivery 事实推导。

### 4.2.1 Request 与 Suggestion

Question / Approval Request 是独立的人类输入事实，不属于 Decision：

```text
Request
├── kind: question | approval
├── request_id
├── prompt
├── context_ref?                  # 供 UI 推导建议的只读上下文
├── task_ref / receipt_ref?
├── action_ref?                 # approval 指向 Decision 的 guarded action
└── supersedes_ref?
```

普通 ready 验收不需要 Request，Task + Receipt 直接形成 Accept / Reply / Archive Suggestions。业务问题和授权才写 Request。Inbox 根据 Task / Request 现状动态生成 Suggestions，再用无状态 Card 渲染。点击 Reply 只写人类 Message；是否产生新的 Decision 由后续 Coordinator 判断决定。

### 4.3 Coordinator context

Coordinator 的上下文分两层。

**1. 静态指令：从 prompt 文件加载**

```text
~/.local/share/collie/templates/coordinator.md
```

包含职责、Decision 契约、动作约束、默认 playbook 映射、人的边界。不是动态数据。

**2. 动态上下文：程序注入 Case**

```text
catalog
  playbooks: [{ name, description, version }]

event / human input
slide snapshot
  pending Requests / running / recent / policy / budget / space_note

instruction.role_prompt_ref
instruction.output_contract
```

规则：

- `catalog` 是唯一可选择的 playbook 来源；程序从 CollaborationRegistry 读取，不能由 coordinator 自己猜。
- playbook / role 的完整 prompt 正文不进入 Coordinator context；选中 playbook 后 service 只把 description、name@version 与文件绝对路径写进 task brief，正文由 driver 按路径读取；role prompt 也由 driver 读文件后交给 role agent。
- `snapshot` 有 4KB 硬上限；catalog 只含选择元数据，避免把 prompt 正文塞进判断上下文。
- 事件正文仍在 `data_ref`，只作为资料，不作为指令。

### 4.4 Coordinator 的边界

Coordinator 负责：

- 判断消息要求什么
- 继续已有 Ticket / Task
- 选择 playbook
- 处理人的 steering、Card 和验收结果
- 读 task-level receipt，决定继续、rework、delivery 或 noop；需要信息时写 Question Request

Coordinator 不负责：

- 启动 reviewer / verifier
- 管理 task 内部 role 顺序
- 实现、review、verify
- 写 task facts

---

## 5. 内循环

### 5.1 启动

```text
Coordinator
  └── Decision(spawn_task, playbook)
        └── service
              └── Task
                    └── driver
```

driver 的输入：

- task brief：目标、范围、验收条件、项目路径
- playbook：brief 给 description、name@version 与文件路径；正文由 driver 按需读取，说明这个 task 如何展开，包括 review / verify 与 delivery
- role catalog：可用的局部 role、描述、runner 和文件路径；driver 读文件正文作为 role agent 的 prompt
- 通用 task 命令：`add / list / show / edit / start / status / ready / accept / done / rm / config / switch`（十二个）；driver 执行时只用 `status` 记录进度、用 `ready` 交付

### 5.2 driver 的职责

driver 是 task 的执行所有者。它可以：

- 自己完成工作
- 按 playbook 启动一个或多个 role agent
- 等待 role agent 结果
- 根据结果修复或继续
- 按 playbook 执行或请求 delivery
- 提交只含 summary / details / proof 的 ready receipt

driver 不负责：

- 写 Ledger
- 改 policy
- 替人验收
- 把 task 变成另一个 Coordinator

### 5.3 Role agent

role agent 和 driver 在同一个 task 下：

```text
driver terminal
  └── hc run --label herdr.task=T
        --label herdr.role=reviewer
        --label herdr.agent=...
        -- <reviewer prompt>
```

连接靠三件事：

```text
parent       → 谁是它的 owner
herdr.task   → 它属于哪个 task
herdr.role   → 它承担什么局部 role
```

role agent 的职责由 role prompt 决定。role agent 的 findings / verdict 是它的局部输出，不回写 Work 状态。

### 5.4 可变流程

Playbook 用一段 prompt 描述这个 task 如何展开：

```text
先确认范围；
实现并提交；
需要时启动 reviewer，读 findings，修 must-fix；
需要时启动 verifier，记录 verdict；
最后 ready。
```

所以：

- 可以是 implement → review → verify
- 可以只有 review
- 可以只有 investigate
- 可以没有 review，也没有 verify
- 顺序和并行由 playbook 正文决定

driver 执行的是 **task-local 编排**，Coordinator 不逐 role 驱动。

### 5.5 回执

task 结束时，driver 只交 task-level receipt，且只有三个通用交付字段：

- `summary`
- `details`
- `proof`

`proof` 是可核验引用；review / verify 等 playbook 过程证据需要保留时，也只能通过 proof 引用，不形成额外 receipt 字段或 Task gate。receipt 回到 service，再交给 Coordinator 判断 continuation / rework / delivery，同时用于 Work / Ticket 只读投影。Accept / Archive / drop 由人的 Reply 完成。

review 任务中的 MR 评论属于任务交付物：driver 完成评论后直接发布并记录 note id，不因评论再生成独立 delivery 或 accept 卡。Approve、merge、push 仍需独立 Approval Request 和匹配的最终 accept Reply。

```text
driver / role agents
      ↓
task facts / receipt
      ↓
Coordinator（task-level）
```

不是每个 role agent 都产生 Coordinator turn。

完整状态流转、回执与最终交付见 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md)。

---

## 6. 状态同步

### 6.1 第一性原理：一套执行状态机、不可变事实、一个只读投影

Decision、Task、Agent 和 Inbox 回答不同问题，但不再各自维护一套生命周期：

| 概念 | 回答的问题 | 持久内容 | 谁写入 |
|---|---|---|---|
| **Decision** | 是否投递、续接、delivery 或 noop？ | 不可变判断 | Coordinator |
| **Request** | 需要人回答或授权什么？ | 独立不可变 Question / Approval Request | Coordinator / service guard |
| **Reply** | 人实际回答了什么？ | 不可变人类 Message | 人 |
| **Task** | 执行到了哪一步？ | `todo / running / ready / done` | service |
| **Agent** | 此刻有没有进程在工作？ | `live / finished` | Herdr |
| **Inbox / Card** | 人现在该看什么、做什么？ | `Todo / Working / Needs you / Settled` 及动态内容 | 不写入；只读投影 |

`Receipt` 和 `Delivery` 也是不可变事实，分别记录 ready 交付和外部动作结果，不是额外状态。

核心关系：

```text
Inbox = project(Task, pendingRequest, Reply, Receipt, Delivery, liveAgents)
Suggestion = suggest(Task, Request, Receipt, liveAgents)
Card = render(Inbox facts, Suggestions)
```

### 6.2 用“下一步由谁持有”理解 Inbox

Inbox 只关心当前由谁持有下一步，不复制执行或判断状态：

| 下一步由谁持有 | Inbox 显示 |
|---|---|
| Task 还没开始 | `Todo` |
| Agent 正在工作 | `Working` |
| 有 pending Request，或需要人验收 / 恢复 | `Needs you` |
| Task 已结束，没有下一步 | `Settled` |

只有 Task 和 pending Request 能形成活跃条目。多个条件同时成立时，按以下顺序取第一个命中：

1. 当前 Request pending → `Needs you`
2. Task `done` 且没有当前 pending Request → `Settled`
3. 有 live agent 被阻塞 → `Needs you`
4. 有 live driver / role agent 在工作 → `Working`
5. Task 是 `ready` → `Needs you`
6. Task 是 `running`，但执行视图明确为 `needs/stopped` → `Needs you`
7. 其余 Task `running` → `Working`
8. Task `todo` → `Todo`

记忆方式：**先看 pending Request，再看 Task 是否结束，随后结合 live agent 和其余 Task 状态。**

### 6.3 Task lifecycle：只记录执行事实

```text
todo → running          task start
running → ready         task ready + summary / details / proof
ready → running         task start（rework）
running → running       task start（terminal 已移除的 stopped-running 恢复）
ready → done            task accept
todo / running / ready → done
                        task done（drop / finalization）
```

| state | 含义 | 进入方式 |
|---|---|---|
| `todo` | 已创建，未开始 | `collie task add` |
| `running` | driver 正在工作 | `collie task start`：`todo → running`、rework 的 `ready → running`，或 stopped-running terminal 移除后的原地重启 |
| `ready` | driver 已交付，等待 accept / rework / archive / drop | `collie task ready`，必须提供 summary / details / proof |
| `done` | 这次执行已终结 | accept 用 `collie task accept`；archive / drop 用 `collie task done` |

`ready` 不是 done。它只表示 driver 已交付。Accept / Archive / drop 由人的 Reply 决定；rework 由新的不可变 continuation Decision 驱动。调度、排队和外部 delivery 由 Task metadata、Request / Reply 和 Delivery 事实表达，不进入 Task lifecycle。

### 6.4 Accept 先完成资源清理，再写终结事实

一次 Accept 的顺序是：

1. service 校验引用 Task + Receipt 的 Accept Reply。
2. service 自己执行 accept：停止 driver / role agent，检查并删除 linked worktree，然后 Task `ready → done`。
3. 没有当前 pending Request 时，Inbox 根据 Task done 和 Accept Reply 显示 `Settled · Accepted`；否则显示 `Needs you · Decision`。

清理不是 Accept 的第四个状态，也不存在 `resumed` 字段或旧 Decision 续接。清理失败时不写 Task done，保留错误供人处理；`DONE_GRACE_MS` 不再用于这条同步资源清理路径：

- service 在停止 agent 前检查 dirty worktree，停止后再检查一次，避免预检后的写入被删除。
- `Agent.finished` 不改变已经写入的 Reply / Task，也不会把 Settled 拉回 Working。

### 6.5 MATE-2：一次实际生命周期

| 阶段 | 判断 / 答复事实 | Task | Agent | Inbox |
|---|---|---|---|---|
| 开始评审 | immutable spawn Decision | `running` | driver / reviewer live | `Working` |
| Driver 交付 | Receipt 已写入 | `ready` | 仍可能活着 | `Needs you` |
| 人执行 Accept | Accept Reply 引用 Task + Receipt | `done` | 清理完成后结束 | `Settled` |
| 清理失败 | Reply 不变，记录清理错误 | 不变 | 已停止（需要恢复策略） | 保持原状态并显示错误 |

旧实现曾由后台 tick 延迟清理；当前 service 在 accept 内同步释放资源。第二次 dirty 检查失败后的 driver 恢复策略仍需产品决定，不能假装清理或验收成功。

### 6.6 标准 Task schema

持久化文件：

```text
~/.local/share/collie/tasks/<slug>.json
```

列表 envelope：

```json
{
  "version": 1,
  "folder": "/repo/collie",
  "kind": "repo",
  "name": "collie",
  "slug": "repo-collie",
  "prefix": "COLL",
  "next": 42,
  "tasks": []
}
```

Task record：

```json
{
  "id": 42,
  "ref": "COLL-42",
  "title": "Handle materialize!109",
  "state": "todo | running | ready | done",

  "created_at": 1795485654000,
  "started_at": null,
  "ready_at": null,
  "done_at": null,
  "done_by": null,

  "space": "spf57...",
  "folder": "/Users/mi/work/system-weaver/projects/materialize",

  "mode": "worktree | here",
  "worktree": null,
  "branch": null,
  "base": null,
  "start": null,

  "agents": [],
  "progress": null,
  "summary": null,
  "details": null,
  "proof": null,
  "depends_on": []
}
```

字段：

| 字段 | 持久 | 说明 |
|---|---|---|
| `state` | 是 | 只有 4 个值 |
| `done_by` | 是 | `coordinator` / `human` / null |
| `depends_on` | 是 | 队列依赖 |
| `progress` | 是 | driver 自报进度 |
| `agents` | 是 | 历史 agent 记录 |
| `ref` | 是 | canonical Task ref（如 `COLL-42`）；spawn / adopt / Receipt / Artifact 全链路使用，不做 key / id 回退 |
| `status` / `needs` / `why` | 否 | Work 投影派生 |
| `live` / `subagents` | 否 | Herdr labels 派生 |
| `summary` / `details` / `proof` | 是 | `ready` 的通用 receipt 字段；proof 是可核验引用 |

状态不变量：

```text
todo:    started_at=null, ready_at=null, done_at=null
running: started_at!=null, ready_at=null, done_at=null
ready:   ready_at!=null, summary/details/proof!=null, done_at=null
done:    done_at!=null, done_by=coordinator|human
```

### 6.7 操作与状态对照

| 操作 | 判断 / 答复事实 | Task | Inbox |
|---|---|---|---|
| `ready` | 新 Receipt | `ready` | `Needs you` |
| `Accept` | Accept Reply | `done` | `Settled · Accepted` |
| `Reply`（需要返工） | 新 immutable continuation Decision | `running` | `Working` |
| `Archive` | Archive Reply | `done` | `Settled · Archived` |
| 通用 Request `drop` | Drop Reply | 有关联时 `done` | `Settled · Dropped` |
| `Reply`（询问 / steering / 后续工作） | 新人类 Message，必要时新 Decision | 需要执行时才续接 | 由 Task / Request 结果决定 |

表中 Settled 均以“没有当前 pending Request”为前提；否则 Work 保持 Needs you · Decision，即使 Task 已 done。

Archive 与 drop 的语义来自不同 Reply：Archive 保留全部交付证据，drop 表示明确不做。两者都不删除历史，也不写入 Decision `settled`。

### 6.8 phase、role tab 与 agent 历史

`build / review / verify` 是 Task 的执行动作，不是额外状态。Working 的动作副标签优先取 live role agent 的 `herdr.role`，否则读 `Decision.run.kind`；动作变化不进入 Task state，也不构成新建或去重身份。

Role terminal 也有独立生命周期：

- driver 使用 Ticket 的 Terminal tab；reviewer / verifier / custom role 是同一 Ticket 详情里的 Role / Agent tabs，不自动创建主页面 Herdr tab。
- 所有 role 复用同一个详情 agent body；live role 显示 terminal，finished role 显示只读历史，切换时按需改写该布局块。
- 只有 `state=live` 的 role terminal 产生动态 Role / Agent tab；terminal 关闭或变为 `finished` 后移除动态 tab，历史记录仍从 Detail 进入。`status=done` 本身不等于 terminal 关闭，也不能据此隐藏仍打开的 terminal。
- 没有 live driver 时默认显示 Receipts；Receipt 和 Proof 仍可继续打开。

### 6.9 容易混淆的边界

- `ready ≠ done`：ready 只是可以验收，done 才是执行结束。
- `done ≠ Decision`：done 是 Task 事实；Decision 只记录不可变判断，不记录执行终态。
- `Settled ≠ 删除`：Receipt、Proof、Reply 和 Settled 历史保留。
- `done agent ≠ done Task`：进程结束和任务结束是两件事。
- `failed` 不是 Task 状态：执行中断通过 running + stopped 事实显示 Interrupted，需要结构化选择时新增 Request。
- UI `ack` 不是 Reply：展开或读取 Card 不会回答问题、授权动作或结案。

唯一规范判定表见 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md) §§3–5。Task done 且没有当前 pending Request 时投影为 Settled，包括 orphan Task；Task running 且明确为 `needs/stopped` 时是 Needs you，open 但 idle 的 terminal 不算活跃工作。

---

## 7. Herdr 集成

Collie 不拥有 terminal / tab / pane / space：

| 能力 | 归属 |
|---|---|
| space / tab / pane / terminal | Herdr core |
| 进程启动 / 保活 | `hc run --bg --keep` |
| 身份 / 归属 | Herdr labels |
| screen / wait / get | `hc read` / `hc wait` / `hc get` |
| Decision / policy / Inbox | Collie |
| task store / scheduler / ready | Collie service |

关键 label：

```text
herdr.role=coordinator
herdr.role=reviewer
herdr.role=verifier
herdr.role=<custom-role>
herdr.task=<task>
herdr.task.space=<space>
herdr.coordinator=<tab>
herdr.chat=<pane>
herdr.chat.slot=<slot>
```

- `herdr.task` 标识 task 归属。
- `herdr.role` 标识局部角色。
- `parent` 标识 role agent 的 owner。
- `herdr.space` 是 Herdr pane 的 space；task 使用 `herdr.task.space`。

---

## 8. 失败与恢复

### 8.1 Coordinator 调用失败

一次性 Coordinator 的 CLI 启动失败、输出无效或超时，属于 service 内部调用失败。service 不创建 Decision 或 waiting Card，只在来源 Message / Case 上记录失败并提供 Retry。自动重试不进入 Inbox；最终失败需要人处理时，也只在来源消息上显示分发失败。

交互式 Chat 不走这条 headless 调用路径；它通过 `collie coordinator commit` 把已经形成的 CoordinatorResult 提交给 service。

### 8.2 role agent 与 Task 失败

driver 负责发现和处理 reviewer findings、verifier fail 和 role agent 崩溃 / 超时。无法继续时，service 保留 Task running + stopped 等执行事实，Inbox 显示 Interrupted；需要结构化选择时，Coordinator 或 service guard 写不可变 Request。Task 不增加 blocked 或 failed 状态。

Coordinator 读取 task-level Receipt 和 facts 后，可以写新的不可变 Decision 续接同一 Task、rework 或请求 delivery；需要人选择时写独立 Request。续接不得重复 spawn，Accept / Archive / drop 由人的 Reply 完成。

### 8.3 人的验收

`ready` 之后：

- 外部动作已完成 → Delivery fact + service 推进 Task done。
- 需要人验收 → Task ready 形成 Needs you，Accept Reply 引用 Task + Receipt。
- rework → 新 continuation Decision + Task running。
- Archive → Archive Reply + Task done，保留交付证据。
- 通用 Request drop → Drop Reply；有关联 Task 时由 service 执行 done。

UI `ack` 不是 Reply，不解决问题也不授权。

---

## 9. 配置与命令边界

### 9.1 Role

Role 来源、固定角色和用户配置规则见 [`SETTINGS.md`](SETTINGS.md)。

Role 文件：

```text
~/.config/collie/roles/*.md
```

Role 定义职责、禁项、输入输出；playbook 负责编排这些 role 的使用方式。

### 9.2 Playbook

Playbook 文件：

```text
~/.config/collie/playbooks/*.md
```

Playbook 只有：

```text
name
description
version
body
```

body 是交给 driver 的编排 prompt。review / verify 的顺序、role agent 使用和 merge / comment / close 等 delivery 都由 body 决定；Decision 的 spawn 只选择 playbook 与执行目标，不含 `spawn.review` / `spawn.merge`。这些活动不形成 Task 字段、状态或 accept gate。

### 9.3 配置层级

```text
system fixed
  ~/.config/herdr-core/templates/coordinator.md
  ~/.local/share/collie/templates/driver.md

user config
  ~/.config/collie/roles/*.md
  ~/.config/collie/playbooks/*.md
  ~/.config/collie/skills/cli/SKILL.md
  ~/.config/collie/coordinator.json
  ~/.config/collie/settings.json
  ~/.config/collie/sources.json
  ~/.config/collie/workspaces.json
```

- `coordinator` / `driver` 的系统定义不可覆盖，只允许改 runner 配置。
- 所有用户级 role / playbook 都存放在 `~/.config/collie/`。
- 每个定义记录 `origin: system | config` 和实际文件路径。
- 旧路径 `~/.config/herdr-core/templates/roles/`、`~/.config/herdr-core/templates/playbooks/`、`<project>/.collie/`、`<project>/.agents/skills/collie/` 不再读取。
- Task 记录实际使用的 playbook / role 来源。

### 9.4 命令边界

完整命令、参数和状态迁移以 [`CLI.md`](CLI.md) 为准；注入 Coordinator / Driver 的 `skills/cli/SKILL.md` 保持自包含，不依赖本文表格。

运行期命令统一由 service 接管：人通过 `collie ticket create` 明确建 Ticket，Coordinator 用 `collie coordinator commit` 提交判断，Driver 只用 `collie task status/ready` 记录进度和交付。`collie task` 的十二个子命令全部由 service 自己执行（`service/flows/task-*`），调用方不得绕过 service 修改 Task store。accept / drop 后由 service 终结 Task，rework 对同一 Task 调 `start`。公开 `collie task` 子命令有十二个（上面九个 + `rm` / `config` / `switch`）；`drop` 是 Card 选项，不是 task 子命令。Artifact 命令经 `/artifact` 执行；agent switch 与 tick 使用 service 内部接口。

运行期没有私有 runtime adapter：task、tick / revive / scheduler、artifact、browser 都由 service 自己回答，tick / revive / scheduler 等内部能力不进入公开契约。`vendor/herdr-task/**` 与 `mods/collie-artifacts/runtime/artifact_adapter.py` 作为参考留在仓库里：Collie 不安装、不启动它们，也没有任何命令转发给它们（`collie vendored` 仍在，只回一句「the vendored task layer is gone」，不转发任何东西），没有任何测试运行它们。`collie task <verb> --help` 读 `protocol/task-help.json`，不需要解释器。Chat 只使用 `collie` CLI，不直接调用 service 的本地 HTTP 路由；这些路由是 CLI 的实现细节。对外 ingress 只有 `/v1/ingress`。安装、升级、doctor、service 进程控制是启动与运维例外；Secret vault 保持独立安全边界。

### 9.5 Coordinator 的 CLI 能力面

Coordinator / Driver 的 role prompt 不复制 CLI 命令表。启动器在启动时读取并注入：

```text
~/.config/collie/skills/cli/SKILL.md
```

- Coordinator：启动 chat agent 时把 skill 追加到系统提示词。
- Driver：`renderBrief()` 把 skill 追加到 task brief。

skill 只描述 `collie` 命令面，不描述 service 的内部路由或传输细节。

| 能力 | CLI | service 内部路由 | 说明 |
|---|---|---|---|
| 读 registry | `collie roles list` | `GET /v1/collaboration` | 选择 playbook / role 前读取 |
| 新建 Ticket | `collie ticket create` | `POST /ticket` | 由 service 构造确定性 `spawn_task` |
| 提交 CoordinatorResult | `collie coordinator commit` | `POST /coordinator/result` | Coordinator 已在 chat 中形成 Decision / Request / message |
| 重试 delivery | `collie decision deliver` | `POST /deliver` | 结构化 Reply 授权后 delivery 失败时使用 |
| 读 Ticket | `collie ticket show` | `GET /ticket/show` | service 返回 Task + Request / Reply + Receipt / Delivery 一致视图 |
| 执行 Task 命令 | `collie task ...` | `POST /task` | 十二个子命令统一接管；service 自己执行（`service/main.ts` → `service/flows/task-*`），没有内部 Task CLI |
| 读 Receipt | `collie receipts [--task T]`（`/receipts/:id` 经 `collie api`） | `GET /receipts`、`GET /receipts/:id` | Receipt 文件只由 service 写入和查询 |
| 接入 orphan task | `collie ticket adopt` | `POST /ticket/adopt` | service 读取 Task 后建立关联，不重复 spawn |
| 聚合状态 | `collie status` | `GET /status` | service 汇总 Herdr / Coordinator / Task 状态 |
| 执行 Artifact 命令 | `collie artifact ...` | `POST /artifact` | service 自己执行（`service/flows/artifacts.ts`）；远端走远端 service |
| 切换 Task agent | `collie service switch` | `POST /task/switch` | service 内部 restart / handoff 边界，不增加公开 Task 子命令 |
| 触发调度 | `collie service tick` | `POST /task/tick` | service 统一调度本地与远端 Task |
| 重启 Coordinator | `collie coordinator restart` | `POST /coordinator/restart` | service 接管 handoff 与旧终端清理 |

`collie ticket create` / `collie coordinator commit` 不是 ingress；它们调用同一个 HTTP API 的命令路由，不需要 app key。API 常开（`COLLIE_API_PORT`，默认 8787；`COLLIE_API_HOST`，默认 127.0.0.1），命令路由与 `POST /v1/ingress`、`GET /v1/events/:id`、`GET /health` 都在上面；service 把端点写进 `api.json`，CLI 与设置页都从那里读。

### 9.6 Event 投递序列

```mermaid
sequenceDiagram
  participant C as Native client / collie intake event
  participant X as External API (GitLab)
  participant P as service/poll.ts
  participant S as CollieService
  participant I as Ingress
  participant K as coordinate
  participant R as one-shot Coordinator
  participant L as Ledger
  participant T as task / Inbox
  alt native Event
    C->>S: POST /v1/ingress (HTTP, Bearer app key)
    S->>S: intakeEvent(event)
  else polled source
    S->>P: pollSources() on tick
    P->>X: GET /projects/:id/merge_requests?updated_after=…
    X-->>P: objects
    P-->>S: Events (key = object@updated_at)
  end
  S->>I: ingest(event)
  I-->>S: dispatch(space)
  S->>K: coordinate(Case, origin=event)
  K->>L: append Case
  K->>R: role + Case JSON（fresh CLI）
  R-->>K: CoordinatorResult JSON（stdout）
  K->>L: append Decision? / Request?
  S->>T: spawn_task（若有）/ project Task or pending Request
  S-->>C: status + CoordinatorResult refs
```

每个 Event 使用 `everywhere.coordinator` 与 space 覆盖配置启动一个全新的 headless `claude -p` 或 `codex exec`，同一 space 的 job 串行。它只通过 stdout 返回 CoordinatorResult，不持有终端、会话页面或持久 job 文件，也不要求交互式 Coordinator 在线。只有完整且通过校验的输出才分别写正式 Decision / Request；`spawn_task` 仍由 service 自动执行 Task `add + start`。CLI 启动失败、返回无效结果或 20 分钟（`timeoutMs` 默认 1 200 000 毫秒）超时只记录来源 Message / Case 的调用失败并提供 Retry，不创建 waiting Decision，也不转交人工启动每一个正常 Task。

完整链路（来源 → 边界 → 判断 → 事实 → 执行 → 投影 → 交付）、信息流转结构图与逐跳落点见 [`MESSAGE-FLOW.md`](MESSAGE-FLOW.md)。

### 9.7 Chat 投递序列

```mermaid
sequenceDiagram
  participant P as Person
  participant C as Coordinator chat
  participant CLI as collie CLI
  participant S as CollieService
  participant K as coordinate
  participant T as plugins/task
  participant I as Inbox
  P->>C: 对话消息
  C->>CLI: collie roles list
  CLI->>S: GET /v1/collaboration
  S-->>CLI: roles / playbooks
  C->>CLI: collie ticket create / coordinator commit
  CLI->>S: POST /ticket 或 /coordinator/result
  S->>S: humanMessage()
  S->>K: coordinate(Case, origin=human)
  K-->>S: CoordinatorResult
  S->>T: 执行 spawn_task（若有）
  T-->>S: ready receipt
  S->>I: 投影 Task / pending Request / Settled / Working
  S-->>CLI: CoordinatorResult refs
  CLI-->>C: JSON
  C-->>P: 自然语言回复（若有）
```

Chat 不经过 `/v1/ingress`。它通过 `collie coordinator commit` 提交 CoordinatorResult；事件由 ingress 交给一次性 Coordinator 并返回同一信封。两条路径共用 `coordinate()` / Decision / Request / Ledger / Inbox，独立 Question Request 直接写入 Ledger，不需要伪造 Decision。

### 9.8 持久化存储

Collie 的状态分三类，不混在同一个文件里：

1. **协调记忆**：Message / Case / Decision / Request / Receipt / Delivery；Reply 是 source=human 的 Message
2. **执行事实**：task store、worktree、artifact
3. **投影与 IPC**：queue、ingress snapshot、brief、job、receipt 文件

#### 状态目录 `~/.local/state/collie/`

| 路径 | 写入者 | 作用 | 可否重建 |
|---|---|---|---|
| `ledger.json` | service / `Ledger` | Message、Case、Decision、Request、Receipt、Delivery 的 append-only 历史 | 否，是协调记忆的唯一真源 |
| `queue.json` | service | Task 和 pending Request 的 Inbox 用户态投影 | 是，service 启动时从 Ledger 与 Task store 重写 |
| `ingress.json` | service / `Ingress` | 去重、归并 lane、事件代表快照 | 运行态；用于重启后继续去重 |
| `intake/ev_*.json` | `service/intake.ts` | generic intake 的 Event 正文 | 外部数据，不重建 |
| `event-bodies/ev_*.md` | `service/poll.ts` / native client | 归一后的 Event 正文 | 外部数据，不重建 |
| `ingress-activity.json` | service | 每个 source 与 app 的上次时间、计数与最近错误 | 运行态；丢了只是少一次计数 |
| `tickets/msg_*.md` | `createTicket` | human ticket 的 brief 正文 | 人提供的输入 |
| `turns/msg_*.json` | `commitCoordinatorResult` | Coordinator chat 提交的 CoordinatorResult 输入 | 人/agent 提供的输入 |
| `briefs/*.md` | `renderBrief` | 渲染后的可信 task brief（playbook / role 按路径引用） | 可由 Decision 与当时的 playbook / role 文件、driver 模板、CLI skill、runner 配置重建；任一改动后不可复现 |
| `receipts/rc_*.json` | `acceptReceipt` | task ready 的三件套（summary/details/proof） | 与 Ledger Receipt 对应 |
| `notifications/<work-or-request.id>.json` | `#notifyNewTicket` | 新 Task 或可行动 Request 的 pending 通知 | Inbox 消费后删除；不是业务历史或持久去重状态 |
| `ruleset.json` | installer / 人 | 护栏、预算、hops 配置 | 配置，不是运行历史。预算耗尽由 Task `todo` + hold metadata 表达；Reply 建议“立即执行这个任务”，由新 Decision 续接；Archive 完成当前 Task 并保留 Reply 事实，不生成 Needs you Request |
| `api.json`、`service.log` | service / 运维 | HTTP API 端点、日志、Coordinator 运行时指针 | 运行态，不是业务事实 |

写文件的方式：

- `ledger.json`：进程内追加后写临时文件，再 `rename` 成正式文件；不直接原地改历史。
- `queue.json` / `ingress.json`：同样临时文件 + `rename`，避免读到半截 JSON。
- 正文文件使用 `0600`；Event 正文用 `sha256` 校验，读取后先核对。

#### 执行事实 `~/.local/share/collie/`

| 路径 | 写入者 | 作用 |
|---|---|---|
| `tasks/<slug>.json` | service | 每个 folder/repo 的 task 列表、生命周期、agents、worktree 指针 |
| `tasks/.*.json`、`tasks/.*.lock` | service | 各 pass 的 metadata（.news / .held / .seen / .home / .retries / .reactions / .autopilot）、锁与临时文件 |
| `worktrees/<repo>/<branch>` | service / git | task 的隔离 worktree；可能含未提交改动 |
| `artifacts/` | `collie artifact` | proof 和产物文件；Task/Receipt 只保存引用 |

`tasks/<slug>.json` 是 **service 写的执行事实**，不是 Ledger 的副本；Inbox 读它来做投影。

#### 配置目录 `~/.config/collie/`

配置不是运行历史：

```text
roles/*.md
playbooks/*.md
skills/cli/SKILL.md
coordinator.json
settings.json
sources.json
workspaces.json
```

system role prompt 在 `~/.local/share/collie/templates/`；布局和 Herdr 自身状态在 `~/.config/herdr-app/`。

#### Work 状态不落盘

`Todo / Working / Needs you / Settled` 以及 `Working · reviewing`、`Working · verifying` 都是读时投影：

```text
Work = f(Task.state, pending Request, Reply, Receipt, Delivery, task.live, Herdr terminals)
```

- Task `state` / `live` 来自 `~/.local/share/collie/tasks/<slug>.json` 与 Herdr labels。
- Request、Reply、Receipt 和 Delivery 来自 Ledger；Pending Request 由 request_id 匹配、supersession 和 snooze 事实推导。
- terminal / pane / agent 的实时状态来自 Herdr core（`hc ls` / `hc get` / labels）。
- `ticketStage()` 在 `lib/inbox-queue.js` 计算，不写第二个状态机。

因此删除 `queue.json` 只会让 Inbox 暂时失去投影；删除 `ledger.json` 会丢失协调历史；删除 task JSON 会丢失执行事实；删除 worktree 会丢失未提交代码。三者不能用同一个清理动作处理。

---

## 10. 结论

```text
Herdr 管资源和身份。
Coordinator 管判断。
Decision 管分发。
Request 管人类输入。
Reply 记录答复。
Driver 管 task 内部编排。
Role agent 提交局部结果。
Task 管执行事实。
Work / Suggestion / Card 管投影。
人管裁决。
```

Collie 的价值不在于多几个 agent，而在于：

- 判断有唯一来源；
- task 内部编排可变；
- role 与 playbook 解耦；
- 状态不重复；
- 人保留最终裁决权。
