# collie

> 概念以 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §2 为准（输入只有 `source` 与 `about`；ticket 是入口不是输入；Inbox = Task 的状态 + 待确认的 Decision）。

**herdr 的双循环插件：事件进，判断，行动出。**

```
外部事件 → Ingress → CoordinatorResult → Task / Request → Receipt / Reply / Delivery
人的对话 ─────────────→ CoordinatorResult（Decision / Request / message）
```

装法、升级、自检与 [shepherdr](https://github.com/eliasstravik/shepherdr) 一致：`./install.sh` → `bin/collie service check`。

## 状态

Decision 是不可变的 dispatch / continuation / delivery / noop 判断，不再具有生命周期。Question / Approval Request 是独立的人类输入事实，Reply 是不可变的人类 Message；Suggestions 与 Card 只在渲染时生成。Task 是唯一执行状态机，保持 `todo / running / ready / done`。Work 只有四个一级状态，是 `Task + pending Request + live agent` 的只读投影，不是第三套状态机。

Work 按优先级取第一个命中的条件：pending Request `→ Needs you`；没有 pending Request 的 Task `done → Settled`；live blocked `→ Needs you`；有 working driver 或 role agent `→ Working`；没有以上条件时，Task `ready → Needs you`，明确 `needs/stopped` 的 running Task 也为 `Needs you`，其余 running 为 `Working`，todo 为 `Todo`。open 但 idle 的 terminal 不算活跃工作。完整判定表见 [`docs/TASK-LIFECYCLE.md`](docs/TASK-LIFECYCLE.md) §§3–5。

Driver 只能通过 `ready` 交付 summary / details / proof。公开 `collie task` 子命令是 `add / list / show / edit / start / status / ready / accept / done / rm / config / switch`（十二个）。普通 ready 不需要 Request，Accept 通过引用 Task + Receipt 的 human Reply 使 `ready → done`，Archive / drop 也通过 Reply 终结 Task；rework 由新的 immutable continuation Decision 对同一 Task 执行 `start`，也覆盖 terminal 已移除的 stopped-running Task。`failed` 不是 Task 状态，执行中断显示为 Interrupted；打开或收起 Card 的 UI `ack` 不等于 Reply 或授权。

Ticket 通常由 Task 驱动。`collie task` 可以产生没有 Decision 的 orphan task；Inbox 直接把它作为 Work 展示，仍可用 `collie ticket adopt` 补上不可变的历史 Decision，不会重复 spawn。独立 Question Request 也可以没有 Task 或 Decision，pending 时同样进入 Inbox。

## 为什么

现在的做法是「外部事件 → 把一段提示词注入 agent 的对话」，由此有四个病：

1. **打断**——机器事件被当成了用户发言；
2. **语义混淆**——`ack`（读过了）被当成 `settle`（处理过了），队列永远清不空；
3. **无全局**——同一件事被派两次；
4. **判断散落**——有的在规则里，有的在提示词里，有的在人脑里。

## 怎么做

- **一个判断者**：每 space 一个 coordinator；外部事件和人的消息都作为 Message 由它判断，没有第二个 dispatcher。统一输出是 `CoordinatorResult { decision, request, message }`，Decision 与独立 Question Request 直接写入 Ledger，只有 Decision actions 进入分发；hops / budget 等内核护栏可以生成系统 Request。
- **两种消息来源**：外部事件和人的消息都是 Message；来源只决定展示和预算，不改变 CoordinatorResult 契约。Reply 也是不可变的人类 Message，不会自动变成 Decision。
- **一个队列**：活跃 Inbox 只由 Task 和 pending Request 组成；Todo / Working 是执行投影，不是队列，Coordinator 调用等待、失败和 noop 不创建 active Work。
- **一个正式出口**：外部机器事件到人的正式决策出口是 Needs you 的无状态 Card；worker 的权限/问题 hook 是另一类终端交互，不伪造 Decision 或 Request。政策由用户定义，coordinator 只能起草不能自改。
- **一个独立界面**：Inbox 是 Collie 自己的工作台；Ticket body 包含 Detail、Terminal 与 Receipts，Detail 承载 task-local Role / Agent 视图。Terminal 属于 driver，非 driver role 不会抢占 driver Terminal。Suggestions 全部在 render-time 生成。
- **一个判断台账**：Ledger 记录 Message、Case、Decision、Request、Receipt、Delivery；Reply 是 source=human 的 Message，Task 由独立 task store 维护。只有 Task 持有执行状态机，Work 与 Card 都是只读投影。
- **交付与证据分离**：Receipt 记录每次 ready 的 summary、details 和 proof refs；Proof 通过现有 viewer 展示，不扫描日志或按发布时间推断。
- **执行与交付分离**：playbook 决定 review / verify 和 merge / comment / close 等 delivery；它们不是 Task 状态或 accept 前置条件。
- **四道缝**：`source`（进）/ `agent`（干）/ `channel`（问人）/ `delivery`（出）。前三个是可替换接口；当前 `source` adapter 仍需写代码，不能只加配置目录。

## 结构

```mermaid
flowchart TB
  H["人<br/>New / Build · Reply"] <--> I["Inbox<br/>Task + pending Request 投影"]
  subgraph OUTER["外循环 · 判断与注意力"]
    CO["Coordinator<br/>唯一控制交点"]
    D["CoordinatorResult<br/>Decision / Request / message"]
    L[("Ledger<br/>Message · Case · Decision · Request · Receipt · Delivery")]
    CO --> D
    D -->|"结果"| CO
    CO <--> L
  end
  subgraph INNER["内循环 · 执行与交付"]
    T["collie task<br/>worktree + driver + role agents"]
    R["Receipt<br/>summary / details / proof"]
    T --> R
  end
  I -->|"输入 / Reply"| CO
  CO -->|"Task / pending Request / Settled"| I
  CO -->|"spawn_task"| T
  R -->|"回执"| I
  T -. "Work 四态投影" .-> I
```

## 扩展方式

当前扩展点是配置，不是新建 `templates/<domain>/`：

- Role：`~/.config/collie/roles/*.md`
- Playbook：`~/.config/collie/playbooks/*.md`
- Source adapter：仍是代码（`service/sources.ts` 等），不能只加目录。

Role / Playbook 使用 skill 风格 `name` / `description` / `version`；详细规则见 [`docs/SETTINGS.md`](docs/SETTINGS.md)。

## 文档

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 双循环、Message/Event/Ingress、Coordinator/policy、状态、流程、Inbox
- [`docs/COLLABORATION.md`](docs/COLLABORATION.md) — Coordinator / Driver / Role agent 与 playbook 编排边界
- [`docs/MESSAGE-FLOW.md`](docs/MESSAGE-FLOW.md) — 一条消息从来源到人看见结果：信息流转结构图 + 交互序列图 + 状态落点
- [`docs/TASK-LIFECYCLE.md`](docs/TASK-LIFECYCLE.md) — Decision / Request / Reply 不可变事实、Task 状态机、receipt、accept / rework / archive
- [`docs/CLI.md`](docs/CLI.md) — Coordinator、Driver 与运维使用的 `collie` CLI 完整说明
- [`docs/RUNBOOK.md`](docs/RUNBOOK.md) — 安装、排障、回滚
- [`protocol/README.md`](protocol/README.md) — schema 索引

## 依赖

herdr-app（含 herdr-core）、bun、git、至少一个已登录的 CLI agent；使用 GitHub/GitLab delivery 时还需要已登录的 `gh` / `glab`。执行层与 artifacts 都由 service 自己回答（`collie task` / `collie artifact`），不需要 shepherdr 的 `tasks` / `chat` / `artifacts` add-on；运行期与测试都不需要 Python。

Event / Ingress 的机制参照 [agent-autoloop](https://github.com/KKKKhazix/agent-autoloop)：来源自己连进来、`source + key` 去重、同对象归并、hops 熔断。
