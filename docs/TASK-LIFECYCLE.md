# Collie · Task 生命周期

> 概念以 [`ARCHITECTURE.md`](ARCHITECTURE.md) §2 为准。


> Decision、Receipt 和 Delivery 是不可变事实；Task 记录执行状态。
> 待确认的 Decision（代码里仍是 `request` 事实，见 ARCHITECTURE §2.9）与人的回复（一条 human Message）是输入，不是判断。
> Inbox 条目、Attention 和 Card 是只读投影。人的统一动作是 **Accept / Reply / Close / Drop**。

## 1. 对象与写入边界

| 对象 | 持久内容 | 谁写 | 回答的问题 |
|---|---|---|---|
| Decision | 不可变的 why、actions、引用、作者和时间 | Assistant | 是否投递、续接、delivery 或 noop |
| 待确认的 Decision | 不可变的 `question / approval` 请求，含稳定 `request_id` | Assistant、判断面闸门 | 需要人回答或授权什么 |
| 人的回复 | 一条 human Message，回答时携带 `request_id` | 人 | 人作出了什么答复或后续指令 |
| Task | `todo / running / ready / done` | service、driver | 当前执行轮次到了哪里、交付了什么 |
| Receipt / Delivery | 不可变的交付与外部动作事实 | service、driver、delivery adapter | 本轮交付或外部动作实际发生了什么 |
| Inbox 条目 | `Todo / Working / Needs you / Settled` | 无人写入 | 人现在应该关注什么 |
| Attention reason | `Ready / Blocked / Decision / Interrupted` | 无人写入 | Needs you 的具体原因与可用动作 |
| Suggestion | 无持久状态 | 无人写入 | 根据 Task / Request 现状推荐哪些回复选项 |
| Card | 无持久状态 | 无人写入 | 如何把当前事实和 Suggestions 呈现为可操作界面 |
| Agent / terminal | Herdr live 状态 | Herdr | 执行资源是否存活 |

关键规则：

- 一个 Space 只有一个 Assistant；Assistant 不写 Task 执行事实。
- service 管理一次性 Assistant 调用、结果校验、Task 创建与恢复、Reply 授权和资源清理。调用过程不是新的用户态对象，也不进入 Inbox。
- 正式 Decision 只在完整输出通过校验后写入。分析中、CLI 失败、schema 失败和超时不产生 Decision。
- 所有入口共用 `AssistantResult { decision, request, message }`。待确认的 Decision 直接写入账本，message 只回到 chat；不得为问题或自然语言回复伪造 Decision。
- 一个 Task 只有一个当前 driver；driver 可以按 playbook 启动任意 role agent。
- Driver 只把当前轮次推进到 `ready`，不写 Decision，不自行 `done`。
- Inbox 条目、Attention、Card 和 Reply 建议不写回 Ledger 或 Task store。

## 2. 引用关系与工作身份

```text
Decision.run.task_ref ─────▶ Task（零或一个）
Request.request_id ─────▶ Reply.request_id
Approval Request.action_ref ─────▶ Decision 中的 guarded action
Task ready ─────▶ Receipt ─────▶ service ─────▶ Assistant
```

- Decision 只表达投递、续接、delivery 或 noop，不要求绑定 Task；Question Request 可以独立存在，不属于 Decision。
- Approval Request 通过 `action_ref` 引用 Decision 中的具体动作，但不是该 Decision 的 action。
- 直接创建的 Task 可以暂时没有 Decision，并通过 adopt 建立引用。
- canonical `Task.ref` 贯穿 spawn、adopt、Receipt、Artifact 和 Reply。
- 一条 Decision 最多执行一个 `spawn_task`。
- 续接同一工作时写入新的不可变 Decision，引用同一个 Task；不得修改被替代的 Decision，也不得重复创建 Task。
- 新 Decision 可用 `supersedes_ref` 指向被替代的 Decision。被替代内容只保留历史，不形成新的活跃 Inbox 条目。
- 已 `done` 的 Task 不重新打开；后续工作由新的 Decision 建立执行关系。
- `ready` 表示本轮交付完成，不代表结果已被接受；`done` 表示执行记录已经终结。review 的交付带 verdict：`fail` 由 service 在回执之后直接收成 `done`（`done_by: system`），`pass` 留在 `ready`。

## 3. Inbox 收录与 Inbox 一级状态

Inbox 只从 **Task 和待确认的 Decision** 形成活跃条目。Assistant 分析中、内部重试、noop、调用失败和被替代的历史不形成独立条目。调用失败可以附着在来源 Message 上提供 Retry，但不伪装成 Decision 或 Inbox 条目。

orphan Task 仍是 Inbox 条目；没有 Task 的业务 Request 仍可进入 Needs you。不得用“有没有 `task_ref`”作为唯一过滤条件。

Inbox 条目按以下优先级投影：

| 优先级 | 当前事实 | Inbox 条目 |
|---|---|---|
| 1 | 存在当前 pending Request | **Needs you** |
| 2 | Task `done`，且没有当前 pending Request | **Settled** |
| 3 | 任意 live agent `blocked` | **Needs you** |
| 4 | 任意 driver / role agent `working` | **Working** |
| 5 | Task `ready` | **Needs you** |
| 6 | Task `running`，执行视图明确为 `needs/stopped` | **Needs you** |
| 7 | 其余 Task `running`，包括启动阶段 | **Working** |
| 8 | Task `todo` | **Todo** |

只有 `working / blocked` 是活跃 agent 状态。terminal 虽然打开但已经 `idle / done`，不算正在工作。`ready + 必需 role 仍在工作` 仍显示 Working。

终结 Task 不会代替人写 Reply；只有携带匹配 `request_id` 且带非 `later` 结构化 option 的最终 Reply 才能结算一条 ask，或由显式后续 ask Decision 的 `supersedes_ref` 取代。question 的 pending 状态是读时推导的：绑定 Task 全部到 `done`，或对象（context 对象；绑定 Task 覆盖的对象；两者都没有时，提问来源 input 的对象）最新状态为 `closed` / `merged` 时，关联 question 标为 moot、不再 pending，迟到回复只作历史。未 moot 的 pending Request 必须保留，并优先于 Task done 显示 Needs you；approval ask 不因 Task 终结或对象结束而 moot。Delivery 只记录外部动作结果，不改变 ask 的 pending 推导。

Settled 可以显示由 Reply、Task done 或 Delivery 事实推导的二级标签，例如 Accepted / Closed / Dropped。Superseded 只描述被替代的历史，不形成当前 Inbox 条目。评论、合并等具体业务动作保留在 Delivery history，不增加固定 Task 状态。

`Decision.run.kind` 只是当前动作元数据，不生成 Reviewing / Verifying 状态。

## 4. Needs you 的二级原因

Needs you 是注意力分组，不是新的持久状态。下表的 **Decision** 只是沿用现有 UI 文案，表示“需要人判断”，不代表创建了 Decision 对象：

| Attention reason | 底层事实 | 含义 |
|---|---|---|
| **Ready** | Task ready，存在当前轮次交付 | 等待 Accept / Reply / Close |
| **Blocked** | 任意 driver 或 role agent 被问题、权限、认证阻塞 | 等待回答或调整方案 |
| **Decision** | 存在当前 pending Request | 等待 Request 所表达的选择或授权 |
| **Interrupted** | Task running，当前轮未 ready，但 driver 异常退出或 terminal 丢失 | 等待恢复或放弃 |

Interrupted 不是正常目标状态：

```text
ready + driver 已关闭   → Ready，正常资源回收
done + driver 已关闭，且无 pending Request → Settled，正常终结
done + 任意 pending Request → Needs you · Decision
running + driver 已关闭 → Interrupted，异常中断
```

Task 执行失败不增加 `failed` 状态。需要人恢复时保留 Task 事实并显示 Interrupted；需要结构化选择时，由 Assistant 或 service guard 写独立 Request。

## 5. 统一状态与动作表

人的全局动作是 Accept / Reply / Close / Drop（Close 在线上 protocol 里仍是 `option: "archive"`；`option: "drop"` 在 UI 上 approval Request 显示为 Reject）。Rework、Resume、Run now、Answer 都不是固定按钮，而是 Reply 的上下文意图。

| Inbox 条目 | 二级显示 | 底层事实 | 可用动作 | 回复建议文案 |
|---|---|---|---|---|
| **Todo** | Todo | Task `todo`，含依赖或调度等待 | Reply、Close | “立即执行这个任务” / “调整任务范围：…” |
| **Working** | Working | Task `running`，任意 driver / role 正在工作 | Reply、Close | “调整当前方向：…” / “先说明当前进展” |
| **Needs you** | **Ready** | Task `ready` | **Accept**、Reply、Close | “继续修改：…” / “再检查一遍当前结果” / “解释这次交付” |
| **Needs you** | **Blocked** | live agent 被阻塞 | Reply、Close | “回答问题：…” / “换一种不需要该权限的方案” |
| **Needs you** | **Decision** | pending Request，Task 可选 | Reply、Close；ready 交付时可 Accept | “回答这个选择：…” / “补充约束：…” |
| **Needs you** | **Interrupted** | Task `running`，当前轮未 ready 且异常停止 | Reply、Close | “从当前进度继续” / “换一种方式恢复执行” |
| **Settled** | Settled | Task `done`，且没有当前 pending Request | Reply（后续工作） | “基于这个结果继续：…” / “解释其中一点：…” |

补充约束：

- Accept 只在存在可验收交付时显示，并引用对应 Receipt。
- Close 对所有非 Settled 条目可用，Settled 后隐藏。
- Ready 后的 Reply 如果需要继续执行，必须先 `ready → running`。
- Interrupted 后的恢复是 `running → running`，不是 Rework。
- 仅询问交付内容时，Assistant 直接回答，不启动 driver。
- Card 的展开、收起和本地关闭只是 UI 状态，不改变 Inbox 条目或授权事实。

## 6. ask Decision、Suggestion 与 Reply

需要人输入的提问是一条只带一个 `ask` action 的不可变 Decision（`request_id` 即这条 Decision 的 id），没有独立的 Request fact，也没有生命周期：

```ts
type Ask = {
  kind: "question" | "approval"
  prompt: string
  context_ref: string | null      // 指向不可变 context payload
  task_ref: string | null
  receipt_ref: string | null
  action_ref: string | null       // approval 时指向 Decision 的具体 guarded action
}
```

- `question` 用于缺少信息、Space / branch 选择或需要人作业务判断的场景，可以没有 Task；对象上恰好一个活跃 Task 时由 bound / stale gate 直接写 continuation Decision，不再发 question。
- 多候选 question 的 `context_ref` 指向不可变 context fact：含对象 kind/id/url、event revision 与 data_ref、候选 Task ref/状态及续接效果。payload 不保存 `options`，选项只在 render / 校验时派生为 `continue:<task_ref>`；无候选、无 `task_ref` 的独立 question 派生为 `answer`。
- `approval` 用于 merge、close、push、policy 等授权。service guard 让它通过 `action_ref` 指向原 Decision 的精确动作；不能由 UI 提交另一份参数。
- ask Decision 可通过 `supersedes_ref` 取代另一条 ask Decision；原始记录保持不变。
- 普通 ready 验收不需要 ask，Task `ready` + Receipt 就足以生成验收界面。

Reply 是不可变的人类 Message。普通 steering 可以不回答 Request；结构化回答携带 `request_id`：

```ts
type Reply = {
  request_id: string | null
  task_ref: string | null
  receipt_ref: string | null
  option: string | null
  message: string
  turn_id: string
  snooze_until: string | null
}
```

当前待答复 ask 由事实推导：

```text
Final Reply = 匹配 request_id，且携带非 "later" 结构化 option 的 Reply
Comment     = 无 option 或带 --comment 的回复（只记人消息，不结算）
Snoozed = 最新 later Reply 的 snooze_until > now
Pending ask = ask 已写入
              + 没有 Final Reply
              + 没有被新 ask 替代
              + 未 moot
              + 不处于 Snoozed
Moot = 绑定 Task 全部 done，或对象最新状态 closed / merged（含同对象 Delivery）
```

- `later` 是带 `snooze_until` 的 snooze Reply，不是最终答复。到期后即使该 Reply 已存在，同一 ask 仍重新成为 pending。
- 新 ask 的 `supersedes_ref` 使被替代的 ask 不再显示，但不改写记录。
- moot 后的迟到回复只作历史，不续接、不执行动作。
- UI 关闭 Card 不写入 Reply，也不结案；重新打开时应能恢复同一 pending ask。
- `turn_id` 防止一次人类输入重复提交；`request_id` 防止一个 Approval Request 的授权动作重复执行。

**点击 Reply 不会自然生成 Decision。** Reply 只记录人的答复或后续指令；自由文本、`--comment` 或不带 option 的回复不结算提问。例外是结构化回答 question 的 `continue:<task_ref>`：它会在同一轮结算请求并写入引用该 Task 的不可变 continuation Decision（`running → needs-you → running`）；独立 question 的 `answer` 只结算请求。其他自由文本进入 Assistant 后，只有 Assistant 决定投递、续接或 delivery 时才另外写入 Decision；仅解释或回答问题时不需要 Decision。

普通条目的回复通过原生 `collie-chat.request` 预填 Decision / Task / Receipt 上下文，不直接写 agent terminal。Accept、Close 和高风险授权等结构化选项由 service 校验 Reply 引用后执行。

**授权边界：**自然语言可以表达意愿，但高风险动作必须同时满足：Approval Request 仍是 current、未被替代且未处于 snooze；结构化 Reply 匹配其 `request_id` 且为最终 accept；`action_ref` 仍指向原不可变 guarded action。迟到 Reply 可以保留为历史，但不得触发已被替代或已失效 Request 的动作。

## 7. Ready：交付与资源回收

一轮正常交付：

```text
running
  → driver ready + summary / details / proof
  → Receipt 持久化并关联 Task
  → 关闭本轮 driver 与残留 role terminals
  → Needs you · Ready
```

Driver 的 session、日志、Receipt 和 Proof 已持久化。关闭进程不等于删除历史。资源释放必须发生在 Receipt 落账之后；释放失败只记录错误，不回滚 Receipt，也不让重试生成重复 Receipt。

恢复扫描可以补写缺失的 Receipt。若已有待验收交付，而补写 Receipt 的 `progress.advanced=false`，service 只保留 Receipt 用于去重，保留原验收状态，不重新判断，也不得关闭或接受 Task。若另有 pending Request，也必须保持 pending。

下一轮需要执行时：

```text
Reply
  → Assistant
  → 新 Decision 引用同一 Task
  → ready → running
  → resume 原 session；session 不可用才 handoff
  → Working
```

## 8. Accept / Close：终结与资源清理

Accept 与 Close 使用同一套资源清理，区别只在人的裁决事实：

| 动作 | Task | 持久事实 | 含义 |
|---|---|---|---|
| Accept | `ready → done` | 引用 Task + Receipt 的 Accept Reply | 接受交付 |
| Close | `todo / running / ready → done` | Close Reply（`option: "archive"`） | 不再继续，关闭并保留证据，进入 Settled |

终结流程：

```text
Accept / Close
  → worktree 安全预检
  → 停止 driver 与全部 role agents
  → 关闭 terminals / 动态 Role / Agent tabs
  → 再次检查并删除干净的 linked worktree
  → Task done
  → 没有待确认的 Decision 时条目 Settled；否则 Needs you · Decision
```

资源边界：

| 资源 | 终结后 |
|---|---|
| driver / role 进程 | 停止 |
| 仍打开的 agent terminals | 关闭 |
| 动态 Role / Agent tabs | 移除 |
| linked worktree 目录与 git 注册 | 删除 |
| 主 checkout | 永不删除 |
| Ledger、Decision、Reply、Task 历史 | 保留 |
| Receipts、Proof、session 日志 | 保留 |
| 分支与提交 | 默认保留，用于审计 |

Dirty worktree 不得静默丢弃：

1. 停止 agent 前检查未提交和未跟踪内容。
2. 停止后再次检查，避免预检后的写入。
3. dirty 或删除失败时显示错误，不能伪装成 done / Settled。
4. dirty worktree 一律报错、Task 保持未终结；不存在 force 清理路径，要 Close 必须先提交或删除改动。

Accept / Close 不隐式 merge、comment 或 close；delivery 仍由 playbook / Decision 控制，并单独记录 Delivery 事实。

### 8.1 无主终端回收

ready / Accept / Close 之外仍有终端活着，只有两种来源：store 在 service 之外被删掉，或 Receipt 落账后的 `release` 失败（§7 只记录错误）。两者都让 live 终端失去唯一的主人。

- service 在 tick 里判定归属：live 终端的 `herdr.task`（`<store>#<id>`）在任何 store（含 archived）都找不到对应 Task，即为无主。
- 无主终端直接 `hc kill`；判定归属是 service 的职责，Herdr 只执行。
- 另一台机器的终端（`machine/t7`）由那台机器的 service 回收。
- 回收失败只记录错误，不阻塞 Receipt 对账，也不回滚任何已落账事实。

## 9. Receipt / Proof 与历史

每次真正推进到 ready 都产生新的 Receipt；Rework 不覆盖历史。

```text
Task ready
  → Receipt { summary, details, proof.refs }
  → Proof / commits / files / comments / logs / URLs

Accept / Close
  → 不再产生 Receipt
  → 已存在 Receipt 与 Proof 全部保留
```

条目 固定提供 **Detail / Terminal / Receipts**：

- Detail：Task 元信息、Inbox 条目 / Attention、等待原因、Decision / 回复 / Delivery 历史、Proof 入口。
- Terminal：当前或最近 driver 的执行上下文，不被 role agent 抢占。
- Receipts：该 Task 每一轮 ready 的完整交付记录。
- 动态 Role / Agent tab 只来自仍打开的 terminal；terminal 关闭后从 tab 移除，历史从 Detail 进入。

条目 标题和 Task ref 保持稳定。来源固定为首个 Case.message，不被后续 Receipt 或新 Decision 改写。

## 10. 状态图与端到端流程

```mermaid
stateDiagram-v2
  [*] --> todo: task add
  todo --> running: start
  running --> ready: ready + Receipt
  ready --> running: Reply / rework
  running --> running: Reply / interrupted recovery
  ready --> done: Accept / Close
  todo --> done: Close
  running --> done: Close
  done --> [*]
```

```mermaid
sequenceDiagram
  participant H as Human
  participant C as Assistant
  participant S as CollieService
  participant D as Driver
  participant T as Task store

  C->>S: immutable Decision(spawn_task)
  S->>T: add + start
  S->>D: start driver
  D->>S: ready + summary / details / proof
  S->>T: persist Receipt
  S->>D: release terminals after commit
  S->>C: task.ready
  C-->>H: Needs you · Ready
  H->>S: Accept / Close Reply with Task + Receipt refs
  S->>D: stop agents
  S->>T: cleanup worktree + done
  S-->>H: Settled from Task + Reply facts
```

## 11. 不变量

- Decision、Request、Reply、Receipt 和 Delivery 写入后不可变；不为它们建立生命周期。
- Task 只有 `todo / running / ready / done`，没有 review、verify、stopped、interrupted 子状态。
- Inbox 条目 / Attention / Card 永不反写持久状态。
- 活跃 Inbox 条目只能来自 Task 或 pending Request；分析中或失败的 Assistant 调用、noop 和被替代历史不得产生活跃条目。
- Pending Request 只能由 Request + Reply 事实推导，不能由 Card `state` 推导。
- 一个 Task 只有一个当前 live driver；接管后被接管的 driver terminal 必须关闭。
- ready 后 driver 是否存活不改变 Ready 语义。
- Accept 只能接受 ready 交付；Close 可终结任何非 Settled Inbox 条目。
- 所有资源清理由 service 执行，UI 不直接杀进程或删 worktree。
- Receipt 只能来自真实 ready，不能从 chat、日志或时间窗口推断。
- 非推进 Receipt 不得关闭已有验收 Inbox 条目。
- Accept / Close 不隐式 merge、comment 或 close；delivery 仍由 playbook / Decision 控制。
