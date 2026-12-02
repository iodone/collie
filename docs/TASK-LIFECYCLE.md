# Collie · Task 生命周期

> Decision 记录判断，Task 记录执行，Work / Attention 是 Inbox 的只读投影。
> 人的统一动作只有 **Accept / Reply / Archive**；资源生命周期不改变业务状态语义。

## 1. 对象与写入边界

| 对象 | 持久状态 | 谁写 | 回答的问题 |
|---|---|---|---|
| Decision | `open / waiting / settled` | Coordinator、service、system | 该不该做、当前需要什么判断、如何终结 |
| Task | `todo / running / ready / done` | service、driver | 当前执行轮次到了哪里、交付了什么 |
| Work | `Todo / Working / Needs you / Settled` | 无人写入 | 人现在应该关注什么 |
| Attention reason | `Ready / Blocked / Decision / Interrupted` | 无人写入 | Needs you 的具体原因与可用动作 |
| Agent / terminal | Herdr live 状态 | Herdr | 执行资源是否存活 |

关键规则：

- 一个 Space 只有一个 Coordinator；Coordinator 不写 Task 执行事实。
- 一个 Task 只有一个当前 driver；driver 可以按 playbook 启动任意 role agent。
- Driver 只把当前轮次推进到 `ready`，不写 Decision，不自行 `done`。
- service 负责 Task 创建、恢复、终结和资源清理。
- Work、Attention reason、Reply 建议均不写入 Ledger 或 Task store。
- Role 名称不参与 Work 状态机。reviewer、verifier 或自定义 role 都只是执行资源。

## 2. Decision 与 Task 是引用关系

```text
Decision.run.task_ref ─────▶ Task
Task ready ─────▶ Receipt ─────▶ service ─────▶ Coordinator
```

Decision 可以只有 Card 而没有 Task；直接创建的 Task 也可以暂时没有 Decision，并通过 adopt 接入。

- canonical `Task.ref` 贯穿 spawn、adopt、Receipt、Artifact 和 Reply。
- 一条 Decision 最多执行一个 `spawn_task`。
- Rework 复用同一 Decision 与 Task，不创建第二个 Task。
- 已 `done` 的 Task 不重新打开；后续工作由 Coordinator 决定新的执行关系。
- `ready` 表示本轮交付完成，不代表结果一定被接受。
- `done` 表示执行记录已经终结。

## 3. Work 一级状态

Work 按以下优先级投影：

| 优先级 | 当前事实 | Work |
|---|---|---|
| 1 | Decision `settled` | **Settled** |
| 2 | Decision `waiting` | **Needs you** |
| 3 | 任意 live agent `blocked` | **Needs you** |
| 4 | 任意 driver / role agent `working` | **Working** |
| 5 | Task `ready` | **Needs you** |
| 6 | Task `done` | **Settled** |
| 7 | Task `running`，但执行视图明确为 `needs/stopped` | **Needs you** |
| 8 | 其余 Task `running`，包括启动阶段 | **Working** |
| 9 | 其他情况 | **Todo** |

只有 `working / blocked` 是活跃状态。一个 terminal 虽然打开但已经 `idle / done`，不算正在工作。

Settled 可以显示通用终结结果作为二级标签：`Accepted / Archived / Dropped / Superseded / Expired / Failed`。评论、合并等具体业务动作不生成固定的二级状态；未知 outcome 也只显示 Settled。

`Decision.run.kind` 如果存在，只是当前动作的元数据，不生成固定的 Reviewing / Verifying 状态。Inbox 的统一显示就是 `Working`。

## 4. Needs you 的二级原因

Needs you 是注意力分组，不是新的持久状态。二级 reason 决定解释和动作：

| Attention reason | 底层事实 | 含义 |
|---|---|---|
| **Ready** | Task ready，存在当前轮次交付 | 等待 Accept / Reply / Archive |
| **Blocked** | 任意 driver 或 role 被问题、权限、认证阻塞 | 等待回答或调整方案 |
| **Decision** | Decision.waiting，存在明确 Card | 等待 Card 所表达的选择 |
| **Interrupted** | Task running，当前轮次尚未 ready，但 driver 异常退出或 terminal 丢失 | 等待恢复或放弃 |

### Interrupted 不是正常目标状态

底层可以记录 `needs=stopped`，但产品显示为 **Interrupted**。它表示异常中断，不是人为设计的一种“等待下一轮”状态。

```text
ready + driver 已关闭   → Ready，正常资源回收
done + driver 已关闭    → Settled，正常终结
running + driver 已关闭 → Interrupted，异常中断
```

## 5. 统一状态与动作表

人的全局动作只有 Accept / Reply / Archive。Rework、Resume、Run now、Answer 都是 Reply 在特定上下文中的意图，不再增加固定按钮。

| Work | Inbox 二级显示 | Task | Driver / role 状态 | 可用动作 | Reply 建议文案 |
|---|---|---|---|---|---|
| **Todo** | Todo | `todo` | driver 未启动，或等待依赖 / 调度 | Reply、Archive | “立即执行这个任务” / “调整任务范围：…” |
| **Working** | Working | `running` | 任意 driver 或 role 正在工作 | Reply、Archive | “调整当前方向：…” / “先说明当前进展” |
| **Needs you** | **Ready** | `ready` | 本轮已交付；driver 可 idle 或已关闭 | **Accept**、Reply、Archive | “继续修改：…” / “再检查一遍当前结果” / “解释这次交付” |
| **Needs you** | **Blocked** | 通常 `running` | 任意 driver 或 role 被阻塞 | Reply、Archive | “回答问题：…” / “换一种不需要该权限的方案” |
| **Needs you** | **Decision** | 由 Card 内容决定 | Decision.waiting | Reply、Archive；ready 交付时可 Accept | “回答这个选择：…” / “补充约束：…” |
| **Needs you** | **Interrupted** | `running` | 当前轮未 ready，但 driver 异常停止 | Reply、Archive | “从当前进度继续” / “换一种方式恢复执行” |
| **Settled** | Settled | `done`，或 Decision settled | 执行资源已关闭；历史保留 | Reply（后续工作） | “基于这个结果继续：…” / “解释其中一点：…” |

补充约束：

- Accept 只在存在可验收交付时显示。
- Archive 对所有非 Settled Work 可用，Settled 后隐藏。
- Ready 后的 Reply 如果需要继续执行，必须先 `ready → running`。
- Interrupted 后的恢复是 `running → running`，不是 Rework。
- 仅询问交付内容时，Coordinator 直接回答，不启动 driver。
- `ready + 必需 role 仍在工作` 仍显示 Working；正常 playbook 应在必需 role 完成后才 ready。

## 6. Reply：统一的人类指令入口

Reply 携带当前工作上下文进入 Coordinator，不直接写入 agent terminal。普通 Work 的 Reply 通过原生 `collie-chat.request`（`kind: "prefill"`）把当前状态、预计动作、Decision / Task / Receipt 引用和建议文案放入输入框，不会自动发送。waiting Decision 的 Reply 使用同一通道（`kind: "decision"`）：切换到对应 Coordinator Chat 并显示该 Card，此时不填草稿、不发送消息。

Chat Card 只显示由 Reply 显式打开的 Decision，不把所有 waiting Decisions 主动插入时间线。`card.choices` 提供带编号、说明和推荐标记的上下文建议；点击普通选项直接把该建议作为用户回复发送给 Coordinator，并关闭当前 Card。最后的 Other 只聚焦输入框，预填 Task / Decision / Receipt 引用，保留已有草稿并把光标放在内容末尾，由用户编辑后发送。两条路径都不直接调用 `collie decision answer`，也不直接改变 Task；Coordinator 理解回复后判断后续动作，结构化高风险授权仍由 service guard 执行。Ready 的全局 Accept 继续使用 Receipt 确认弹窗。

```ts
type ReplyContext = {
  decision_ref: string
  task_ref: string | null
  receipt_ref: string | null // 针对某次 ready 交付时携带
  message: string
  turn_id: string            // 防止重复提交
}
```

Coordinator 根据当前事实判断：

| Reply 意图 | 后续 |
|---|---|
| 询问或解释 | 直接回答，不改变 Task |
| 调整正在执行的工作 | steering，保持 running |
| Ready 后要求修改 / 再 review | ready → running，续接同一 Task |
| Interrupted 后要求继续 | running → running，恢复当前轮次 |
| 不需要行动 | noop / hold |
| 产生独立后续工作 | 新 Decision / Task，不重新打开 done Task |

**授权边界：**Reply 可以表达授权意愿，但高风险动作不能仅凭 LLM 对自然语言的理解绕过 Card。原 Decision 的结构化确认与 service guard 仍是执行凭证。

## 7. Ready：交付与资源回收

一轮正常交付：

```text
running
  → driver ready + summary / details / proof
  → Receipt 持久化
  → Decision.receipt_ref 更新
  → 关闭本轮 driver 与残留 role terminals
  → Needs you · Ready
```

Driver 的 session、日志、Receipt 和 Proof 已持久化。关闭进程不等于删除历史。

资源释放必须发生在 Receipt 落账之后，不能让 driver 在 service 收到交付前自行终止。释放失败只记录错误，不回滚已提交的 Receipt，也不让重试生成重复 Receipt。

下一轮需要执行时：

```text
Reply
  → Coordinator
  → 同一 Task ready → running
  → resume 原 session；session 不可用才 handoff
  → Working
```

## 8. Accept / Archive：终结与资源清理

Accept 与 Archive 使用同一套资源清理，区别只在人的裁决语义：

| 动作 | Task | Decision | 含义 |
|---|---|---|---|
| Accept | `ready → done` | `settled / accepted` | 接受交付 |
| Archive | `todo / running / ready → done` | `settled / archived` | 不再继续，归档结束 |

终结流程：

```text
Accept / Archive
  → worktree 安全预检
  → 停止 driver 与全部 role agents
  → 关闭 terminals / 动态 Role / Agent tabs
  → 再次检查并删除干净的 linked worktree
  → Task done
  → Decision settled
  → Work Settled
```

资源边界：

| 资源 | 终结后 |
|---|---|
| driver / role 进程 | 停止 |
| 仍打开的 agent terminals | 关闭 |
| 动态 Role / Agent tabs | 移除 |
| linked worktree 目录与 git 注册 | 删除 |
| 主 checkout | 永不删除 |
| Ledger、Decision、Task 历史 | 保留 |
| Receipts、Proof、session 日志 | 保留 |
| 分支与提交 | 默认保留，用于审计 |

Dirty worktree 不得静默丢弃：

1. 停止 agent 前检查未提交和未跟踪内容。
2. 停止后再次检查，避免预检后的写入。
3. dirty 或删除失败时显示错误，不能伪装成 done / Settled。
4. 只有明确的“丢弃改动并归档”确认才允许 force 清理。

## 9. Receipt / Proof 与历史

每次 ready 都产生新的 Receipt；Rework 不覆盖历史。

```text
Task ready
  → Receipt { summary, details, proof.refs }
  → Proof / commits / files / comments / logs / URLs

Accept / Archive
  → 不再产生 Receipt
  → 已存在 Receipt 与 Proof 全部保留
```

Ticket 固定提供 **Detail / Terminal / Receipts**：

- Detail：Task 元信息、Work / Attention、等待原因、Delivery history、Proof 入口。
- Terminal：当前或最近 driver 的执行上下文，不被 role agent 抢占。
- Receipts：该 Task 每一轮 ready 的完整交付记录。
- 动态 Role / Agent tab 只来自仍打开的 terminal；terminal 关闭后从 tab 移除，历史从 Detail 进入。

Ticket 标题和 Task ref 保持稳定。来源固定为首个 Case.message，不被后续 Receipt 或 revision 改写。

## 10. 状态图与端到端流程

```mermaid
stateDiagram-v2
  [*] --> todo: task add
  todo --> running: start
  running --> ready: ready + Receipt
  ready --> running: Reply / rework
  running --> running: Reply / interrupted recovery
  ready --> done: Accept / Archive
  todo --> done: Archive
  running --> done: Archive
  done --> [*]
```

```mermaid
sequenceDiagram
  participant H as Human
  participant C as Coordinator
  participant S as CollieService
  participant D as Driver
  participant T as Task store

  C->>S: Decision(spawn_task)
  S->>T: add + start
  S->>D: start driver
  D->>S: ready + summary / details / proof
  S->>T: persist Receipt
  S->>D: release terminals after commit
  S->>C: task.ready
  C-->>H: Needs you · Ready
  H->>C: Reply with Decision / Task / Receipt refs
  C->>S: continue / explain / noop
  S->>T: ready → running only when execution is needed
  H->>S: Accept or Archive
  S->>D: stop agents
  S->>T: cleanup worktree + done
  S->>C: settled / accepted or archived
```

## 11. 不变量

- Work / Attention 永不反写持久状态。
- Task 没有 review、verify、stopped、interrupted 子状态。
- 一个 Task 只有一个当前 live driver；接管后旧 driver terminal 必须关闭。
- ready 后 driver 是否存活不改变 Ready 语义。
- Interrupted 只描述 running 轮次的异常中断。
- Accept 只能接受 ready 交付；Archive 可终结任何非 Settled Work。
- 所有资源清理由 service / 私有 Task adapter 执行，UI 不直接杀进程或删 worktree。
- Receipt 只能来自真实 ready，不能从 chat、日志或时间窗口推断。
- Accept / Archive 不隐式 merge、comment 或 close；delivery 仍由 playbook / Decision 控制。
