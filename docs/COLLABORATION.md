# Collie Collaboration Protocol

> 概念以 [`ARCHITECTURE.md`](ARCHITECTURE.md) §2 为准。

**核心：** Assistant 判断，Driver 执行，Role agent 承担局部 role，Task 记录事实。

## 0. Autoloop

Collie 沿用 Agent Autoloop 的循环模型：

```text
事件 / 人的消息 / task receipt
              ↓
          Assistant
              ↓
 AssistantResult { decision, request, message }
       ┌──────┼──────────────┐
       ↓      ↓              ↓
 不可变 Decision    ask Decision    自然语言回答
       ↓              ↓              （仅 Chat）
 Task → Receipt      人的 Reply
       └──── 下一轮 Assistant 判断 ────┘

Task ready + Receipt
  → Accept / Reply / Close suggestions / Inbox 投影
```

- 默认安静，只有需要人时才显示 pending ask 或 ready 交付。
- 执行者交局部事实，Assistant 做全局判断。
- Decision 承载 dispatch / continuation / delivery / noop，或唯一的一个 `ask` action（那条 Decision 就是 envelope 的 `request`）；自然语言回答不是 Decision。
- 一轮可以结束，事情可以继续。
- 人保留不可逆动作和验收的裁决权。

---

## 1. 边界

| 概念 | 作用 | 不负责 |
|---|---|---|
| Space | 协作域：Assistant、policy、Inbox | git repo、worktree |
| Project | 执行域：repo、folder、task store | 人的决策 |
| Assistant | 判断输入、选择 playbook、分发 task | 写代码、review、verify |
| Decision | 不可变判断：why、actions、refs、作者、创建时间；动作是 spawn / ask / egress / noop | 生命周期、执行进度 |
| 待确认的 Decision | 不可变事实：kind、request_id、prompt、可选 context_ref、Task / Receipt refs、action_ref、supersedes_ref | Decision 的 action、回复选项、可执行 choice contract |
| 人的回复 | 一条 human Message：可选 request_id、option / message、turn_id、相关引用 | 自动创建 Decision、改写待确认的 Decision |
| Suggestions | 从当前 Task / 待确认的 Decision 派生的 UI-only 推荐回复 | 持久事实、Decision、固定 options、授权凭证 |
| Card | Task、待确认的 Decision、回复、Receipt、Delivery、live agent 和 Suggestions 的无状态渲染 | 持久化 open / answered / closed 业务状态 |
| Driver | task 的执行所有者，读 playbook 并自行编排 | 跨 task 判断、人的裁决 |
| Playbook | 交给 driver 的工作编排 prompt | driver 的本地执行说明 |
| Role | 职责、禁项、输入输出 | 绑定某个 agent |
| Task | 执行事实：四态、进度、summary / details / proof | 定义 workflow、保存 review / verify / delivery gate |
| Human | 最终裁决 | 交付物 |

接收 playbook 的 agent 是 **driver**；它本身也可以工作，也可以启动 role agent。

---

## 2. Assistant

Assistant 是 space 内唯一判断者。

输入：

- Event
- Human message
- task-level receipt
- policy / queue / recent / budget

输出统一使用 `AssistantResult { decision: Decision | null, request: Decision | null, message: string | null }` envelope，至少一个字段非空。`request` 是一条只带一个 `ask` action 的 Decision（question 或 approval）；Assistant 可以输出 Decision 和 / 或 ask Decision；自然语言 `message` 只允许交互 Chat，Event 必须为 null。service 直接追加有效 Decision（ask Decision 也作为 Decision 追加），只 dispatch Decision actions。只有 Decision 表示工作判断：

```text
Decision（写入后不可变）
├── origin: event | human
├── refs: event / case / task / supersedes?
├── playbook: { name, version }?
├── project?
├── why
├── decided_by
├── decided_at
└── actions[]
```

常用 action 仅限于 dispatch / continuation / delivery / noop：

- `spawn_task`
- 引用同一 Task 的 continuation
- `priority` / `hold`
- `emit_command`
- `noop`

Decision 的 actions 是 `spawn_task` / `emit_command` / `noop` / `ask` 之一；带 `ask` 的 Decision 就是 envelope 的 `request` 字段，Inbox 的 `request_id` 就是它的 id。Assistant 需要业务提问时输出这样一条 ask Decision；只需回答人时输出自然语言。需要高风险授权时，Assistant 仍输出包含精确 guarded action 的 Decision，由 service guard 追加一条 approval ask Decision，并用 `action_ref` 链接该 action。

Assistant 负责：

- 识别输入意图
- 通过新 Decision 继续已有 Task
- 选择 playbook
- 处理需要业务判断的 steering / 自由文本 Reply
- 读 task receipt，决定续接、返工、提问、自然语言回答或 noop

Assistant 不负责：

- task 内部 role 顺序
- 启动 reviewer / verifier
- 执行实现、review、verify
- 写 task facts
- 修改已有 Decision，或把 Reply 写成 Decision 字段

Event 和 human message 共用同一 AssistantResult 契约；入口只改变输入。Assistant 拥有业务判断，service 校验 envelope、直接追加 Decision（ask Decision 也作为 Decision 追加），并只 dispatch Decision actions。guard、driver failure 分别保存为对应事实；Accept / Close 保存 human Reply + Task `done`，外部结果保存 Delivery facts。这些系统写入不产生同 ID Decision revision，也不构成第二个 dispatcher。Driver 不写 Decision。

### 2.1 Assistant context

```text
静态 prompt
  ~/.local/share/collie/templates/assistant.md
  → 职责、边界、Decision / ask 输出契约、默认 playbook 映射

动态注入
  catalog.playbooks: { name, description, version }
  event / human input
  pending asks / running / recent / active / policy / budget / space_note
```

`active` 是 active Task、orphan Task 和 pending ask Decision 的只读列表，提供相关 decision_id、task_ref、request_id（= 那条 ask Decision 的 id）、context_ref、run.kind、目标摘要与详情引用。续接时 Assistant 输出引用同一 Task 的新 Decision，并可带 `supersedes_ref` 指向被替代的 Decision；service 追加新记录并保留 Task，不写同一 Decision 的 revision。续接只发生在人明确指着某个 Task 说话时；事件一律新建一轮（round N+1），同一对象上不允许两个 running Task——上一轮还在跑时 service 自己写 noop，不派这一轮。

程序从 CollaborationRegistry 读取 catalog 并注入 Case；Assistant 只能从 catalog 选择 playbook。playbook / role 的正文不进入 Assistant context；选中的 playbook 由 service 把 description、name@version 和文件绝对路径写进 task brief，正文不内联。

### 2.2 Invocation 与正式输出

事件路径由 CollieService 内部启动 headless Assistant invocation；交互 Chat 用 `collie chat turn` 把人的话交给 service，由 service 跑同一个判断者。invocation 是内部调用，不是新的正式实体。headless Event 与交互 Chat 都支持 `decision=null` 的 ask Decision（`request` 字段），不得为提问伪造 dispatch Decision；Event 的 message 必须为 null，自然语言 message 仅用于 Chat。

只有完整 envelope 通过 schema、来源引用和 action guard 校验后，service 才直接追加 Decision（ask Decision 也作为 Decision 追加），并只 dispatch Decision actions。调用等待、失败和重试均不创建 Decision、ask、Todo 或 Inbox 条目，也没有输出前 pending Todo 投影；重试引用来源 Message / Case。noop 是有效且不可变的 Decision 判断，但不创建 活跃条目，也不发送通知。内部失败不得变成等待人的业务 ask。只有实际新 Task 或可行动 ask 才触发通知。

---

## 3. Driver

每个 task 有一个 driver。

driver 收到：

- task brief：说明、playbook 的 `description (name@version)` 与 playbook 文件绝对路径（不含正文）、`## Driver`、role catalog、Collie CLI
- role catalog：`name / description / file / runner`
- task 命令

playbook 正文和 role 正文都不内联：需要时按 brief / catalog 给出的**路径**自己读。

driver 可以做：

- 自己完成工作
- 按 playbook 启动 role agent
- 等待 role agent 的 findings / verdict
- 修复并继续
- 用 `status` 记录执行进度
- 按 playbook 执行或请求 delivery
- 提交只含 summary / details / proof 的 ready receipt

driver 不做：

- 修改 Ledger
- 修改 policy
- 替人 accept
- 把 task 变成另一个 Assistant

driver 是 task-local 角色，负责当前 task 的执行。

---

## 4. Playbook

Playbook 按 skill 契约分两阶段加载：发现只给元数据，使用时才读正文。

发现阶段：

```text
Assistant catalog    name / description / version
task brief             description (name@version) + 文件绝对路径
```

task brief 的 `## Playbook` 段不内联正文；正文留在文件里，driver 需要时按路径读取。Assistant 永远看不到正文。

正文描述这个 task 如何展开：

- 先做什么
- 何时启动 reviewer
- 如何处理 findings
- 何时启动 verifier
- 什么条件下 ready
- 哪些动作需要人

Playbook 可以写：

```text
实现并提交；需要时启动 reviewer；
review 有 must-fix 就修；
需要三验时启动 verifier；
最后记录 ready。
```

Playbook 按 task 需要选择 implement / review / verify 等步骤，也决定 merge / comment / close 等 delivery 何时执行、何时需要 service guard 追加 approval ask Decision。Decision 的 spawn 只选择 playbook 和执行目标，不含 `spawn.review` 或 `spawn.merge`；Task 不保存这些流程的 gate，accept 也不以 delivery 完成为前提。

---

## 5. Role

Role 定义职责、禁项、输入输出；playbook 负责编排这些 role 的使用方式。

来源规则：

```text
system fixed   assistant / driver      定义只读，runner 可配
user config    ~/.config/collie/roles    用户自定义，可编辑、可新增
```

每个 role 记录 `origin: system | config | defaults`（`defaults` 是安装/开发期的 fallback，不是用户来源）和实际文件路径。

`assistant` / `driver` 的 role 定义不可覆盖；只允许修改 runner。

详细 Settings 交互与配置规则见 [`SETTINGS.md`](SETTINGS.md)。

```ts
type Role = {
  name: string;
  description: string;   // 发现阶段的唯一依据：做什么、何时用、关键禁项
  file: string;          // 正文所在文件
  origin?: "system" | "config" | "defaults";
};
```

`description` 要能独立支撑「何时选它 / 不选它」；正文只在真正启动 role agent 时读取，不进入 Assistant context。

内置角色示例：

- `assistant`：外循环判断
- `driver`：task 所有者，负责局部编排
- `reviewer`：只读审查
- `verifier`：独立验证
- 默认只提供 `reviewer` / `verifier`；其他角色由用户按需添加

Role 和 Playbook 解耦：

```text
Playbook 决定何时用 role
Role prompt 决定这个 role 怎么做
```

driver 从 role catalog 取 role name / description / file，读 `file` 的正文，把正文（而不是路径）作为 role prompt 交给 role agent terminal；role agent 不自己读文件。

role agent 与 Assistant、Driver 一样可以直接运行 `collie log` 读本机统一日志（已免审批）：按 `--since`、`--component mod:<name>`、`--level`、`--task`、`--grep`、`--limit` 缩小范围，`--crashes --json` 看 fingerprint 与 stack。不要把整段日志贴进 prompt/chat/issue，也不要直接翻 state 目录。

---

## 6. Task 与 role agent

### 6.1 启动

AssistantResult 中的 dispatch Decision：

```json
{
  "decision": {
    "origin": "event",
    "event_ref": "ev_...",
    "case_ref": "ca_...",
    "playbook": { "name": "feature", "version": 1 },
    "why": "该输入需要新的执行任务",
    "decided_by": "assistant",
    "decided_at": "2026-11-24T00:00:00Z",
    "actions": [{
      "kind": "spawn_task",
      "risk_tags": [],
      "spawn": { "title": "...", "brief_ref": "...", "base": "current" }
    }]
  },
  "request": null,
  "message": null
}
```

service 创建 task，启动 driver。driver 读 brief；playbook 正文按 `## Playbook` 段给出的路径按需读取。

### 6.2 role agent 连接

driver 启动 role agent：

```text
hc run --bg
  --name <task>-review
  --label herdr.task=<task>
  --label herdr.role=reviewer
  --label herdr.agent=<cli>
  -- <cli> [its args] "<reviewer 文件正文 + brief、diff、已有讨论>"
```

约束：

- role prompt 是 role 文件去掉 frontmatter 后的**正文**：driver 先读 catalog 里的 `file`，再把正文接上任务上下文作为同一条 prompt；role agent 不按路径再读文件
- role agent 是 driver 的 `hc` child
- role agent 共享 `herdr.task`
- role agent 用 `herdr.role` 标识局部角色
- role agent 不创建新 task
- role agent 不写 Task 状态
- role agent 使用 条目 Detail 内的 Role / Agent 视图；条目 body 的 Terminal 始终属于 driver，非 driver role 不抢占它

### 6.3 交接

driver 用：

```text
hc wait <role-agent>
hc read <role-agent>
hc kill <role-agent>
```

读取局部结果。

driver 自己按 playbook 决定 review / verify 是否完成；最后用 `collie task ready` 由 service 直接写入 Task store（`running → ready`）并生成独立 Receipt，再把 task-level receipt 交给 Assistant。`collie artifact` 也由 service 自己的 artifact 流程执行，Receipt 与 Proof 的归属由 service 维护。Driver 不得绕过 service 伪造或补写 Receipt。

role agent 的 findings / verdict 不等于 Task 状态，也不等于 Task 状态。

---

## 7. 状态同步

### 7.1 事实分层

```text
Decision     不可变 dispatch / continuation / delivery / noop / ask 判断
Reply        不可变人类 Message
Task         todo / running / ready / done（唯一执行生命周期）
Inbox 条目    Todo / Working / Needs you / Settled（只读投影）
Suggestions  仅 render-time 存在的 UI 推荐回复
Role agent   live terminal 状态（不进入 task state）
Card         上述事实与 Receipt / Delivery 的无状态渲染
```

### 7.2 Inbox 投影

Inbox 条目只由 Task、pending ask Decision、Reply、Receipt、Delivery、live agent 和 render-time Suggestions 投影，不写回 Ledger 或 task store。唯一规范判定表见 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md)。active items 来自 Task 和 pending ask Decisions；pending Assistant invocation、noop、内部 invocation failure 与被取代的历史不创建 活跃条目。orphan Task 和没有 Task 的有效 question ask 仍可见。Task running 且 live agent 明确 `needs/stopped` 时为 Needs you；idle terminal 不算活跃工作。current pending ask 优先于 Task done：Settled 必须同时满足 Task `done` 和没有 current pending ask。

普通 Task ready + Receipt 直接产生 Accept / Reply / Close suggestions，不需要问人。所有 Suggestions（包括 Accept / Reply / Close 和 ask custom choices）都只在 render-time 根据当前 Task / ask context 生成，不是 Decision，不持久化，也不是固定 options 或可执行 choice contract。人始终可以发送自由文本或 `--comment`，但它只记作人消息，不结算请求。

Card 不持久化 `open / answered / closed`。final Reply 是匹配 `request_id` 且携带非 `later` 结构化 `option` 的 Reply；`--comment`、无 option 或 `later` 都不结算（`later` 只记录 snooze）。一条 ask 是 pending，当它没有 final Reply、未被后续 ask Decision 的 `supersedes_ref` 取代、未 moot，且当前已晚于所有 later Replies 中最新的 `snooze_until`（没有 later 则立即 pending）。snooze 到期后同一条 ask 重新 pending，即使 later Reply 仍存在。展开或本地关闭 Card 只改变 UI view state，不回答 ask、不终结 Inbox 条目，也不授权动作。

条目 body 由 **Detail、Receipts、Terminal、Role / Agent tabs** 组成。Detail 在最左侧，承载 Task 元信息、pending ask / 等待原因、Decision / Reply / Delivery history 与紧凑交付摘要；Receipts 是独立 tab，展示完整交付列表和回执详情。Terminal 属于 driver；reviewer / verifier / role agent 在详情内切换，非 driver role 不能抢占 driver 的默认 Terminal。Receipt 按 Task ref 关联，Proof 通过现有 viewer 展示，不能从日志、publisher 或时间窗口推断交付。

### 7.3 phase

可以显示：

```text
Working · building
Working · reviewing
Working · verifying
```

phase 是读时投影：

- driver 工作 → building
- reviewer 活跃 → reviewing
- verifier 活跃 → verifying

phase 是读时投影；Task 的持久状态保持四态，Inbox 条目自身没有持久状态。

### 7.4 关键规则

- `Task.state` 只有 `todo / running / ready / done`。
- `ready` 只表示 driver 已交付；Task + Receipt 直接提供 Accept / Reply / Close suggestions，无需问人。
- role agent 完成不会自动推进 Task。
- `ready` 不等于 `done`；打开 Card 的 `ack` 不等于 Reply、Accept 或授权。
- Decision、Reply、Receipt 和 Delivery 写入后不可变；Task 是唯一执行生命周期。
- Accept 只执行 `ready → done`；Close 可将非 done Task 终结为 `done`。两者只保存 human Reply + Task `done`，不要求先问人或先有新 Decision。
- Task finalization 不代替人写 Reply 或取代 linked asks；只有显式 final non-later 结构化 Reply 才结算一条 ask，或由显式后续 ask Decision 的 `supersedes_ref` 取代。绑定 Task 全部 done 或对象（context 对象、绑定 Task 覆盖的对象，或独立 question 的来源对象）closed / merged 后，关联 question 标为 moot、不再 pending，迟到回复只作历史；current pending ask 优先于 Task done，未清除 pending 前不能投影 Settled。
- 点击 Reply 不自动创建 Decision；只有后续 Assistant 判断需要 dispatch / continue / deliver 时才追加 Decision。
- 续接创建引用同一 Task 的新 Decision，可带 `supersedes_ref`；原 Decision 不改写，Task 不重复创建。
- 非推进的重复 ready Receipt 只用于去重，不得移除 ready 验收 Inbox 条目或接受 Task。

### 7.5 ask 与 Reply 数据

```ts
// 一条只带一个 ask action 的 Decision；request_id 就是它的 id（dc_…）。
type AskDecision = {
  id: string
  actions: [{
    kind: "ask"
    ask: {
      kind: "question" | "approval"
      prompt: string
      context_ref?: string | null
      task_ref?: string | null
      receipt_ref?: string | null
      action_ref?: string | null
    }
  }]
  supersedes_ref?: string | null
}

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

`context_ref` 指向不可变 context fact（`collie:fact:context:<id>`）：question 的 payload 含对象 kind/id/url、event revision 与 data_ref、候选 Task ref/状态及续接效果；ask 与 payload 都不保存 options，选项只在 render / 校验时派生为 `continue:<task_ref>`，既无候选也无 `task_ref` 的独立 question 派生为 `answer`。question ask 可以不关联 Task；对象上恰好一个活跃 Task 时由 bound / stale gate 直接写 continuation Decision，不再提问。approval ask 必须带 `action_ref`，固定链接到 Decision 中的精确 guarded action；question ask 不需要该字段。ask Decision 可通过 `supersedes_ref` 取代另一条 ask Decision，双方记录都保持不变。

回答一条 ask 的 Reply 携带匹配 `request_id`（= 那条 ask Decision 的 id），普通 Task steering 可将其留空。只有结构化非 `later` 的 option 才结算 ask：question 的 `continue:<task_ref>` 在同一轮结算并写入续接该 Task 的新 Decision，独立 question 的 `answer` 只结算请求；`--comment` 或无 option 只记人消息。`turn_id` 去重一次人类输入，`request_id` 防止同一条 ask 的授权动作重复执行。高风险执行还必须由 service 确认 approval ask 仍 current、unsuperseded、未 snooze 且有效，并校验结构化 final Reply 与原 `action_ref`。对 superseded、moot 或 snoozed ask 的 late Replies 只保留为历史，绝不能执行 guarded action；Suggestion、自由文本和 Card view state 都不是授权凭证。

---

## 8. 回执循环

```text
Assistant chooses playbook
  → task
  → driver
  → role agents / local work
  → task facts / receipt
  → Assistant
```

- role agent 级结果回到 driver。
- driver 级结果回到 Assistant。
- Assistant 不需要每个 role agent 的 turn。
- 需要继续同一件事时，新 Decision 引用已有 Task。

完整状态流转与最终交付见 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md)。

---

## 9. 失败

- reviewer findings → driver 修复
- verifier fail → driver 修复
- role agent 崩溃 / 超时 → driver 重试或升级
- driver 无法处理且需要人补充信息 → Assistant 产生一条 question ask Decision（`request` 字段），Task 不增加 blocked 状态
- Assistant invocation 失败或输出无效 → 不写正式 Decision（含 ask），不创建 Inbox 条目；内部重试引用来源 Message / Case
- Assistant 读 task receipt，决定续接、返工、提问、自然语言回答或 noop；Accept / Close 只由 human Reply + Task `done` facts 驱动，不创建 finalization Decision

不可逆动作使用包含精确 guarded action 的 Decision。service guard 为该 action 追加一条 approval ask Decision，以它的 id 作 `request_id`、以不可变 `action_ref` 链接原 action。只有那条 ask 仍 current、unsuperseded、未 snooze 且有效，并通过原 `action_ref` 校验的结构化 final Reply 才能授权执行。对 superseded 或 snoozed ask 的 late Replies 只保留为历史，绝不执行 guarded action；自然语言、Suggestions 和 Card view state 也不能替代授权。delivery 失败只重试已授权的 `emit_command`，重试时重新确认授权仍有效，不重写 Decision 或 Task。

---

## 10. 命令边界

完整命令、参数和状态迁移以 [`CLI.md`](CLI.md) 为准；注入 Assistant / Driver 的 `skills/cli/SKILL.md` 保持自包含，不依赖本文表格。

人通过 `collie inbox create` 发一条 human Message（带 brief / kind / playbook 提示），service 按输入的 intent 用确定性规则生成 spawn_task Decision，并创建、启动 Task 后立即返回；不唤醒 headless Assistant，也不等 Task 交付。Driver 只用 `collie task status/ready` 记录进度和交付，Receipt 之后由 task 生命周期回到 service 对账。headless Event 与 Chat 都能提交 `decision=null` 的 ask Decision（`request` 字段）；自然语言 message 仅用于 Chat。人通过 `collie question answer` 或 `collie reply` 写入 Reply：回答一条 ask 时携带 `request_id`（= 那条 ask Decision 的 id），普通 Task steering 可携带 Task / Receipt refs 而不携带 request_id。自由文本 / `--comment` 只记人消息、不结算；结构化 question 的 `continue:<task_ref>` 在同一轮结算并写入续接该 Task 的不可变 Decision；其他 Reply 本身不创建 Decision。

普通 ready Task + Receipt 不要求先问人；Accept / Close 后由 service 写入 human Reply + Task `done`，不代替人写 Reply 或取代 linked asks。只有显式 final non-later 结构化 Reply 才结算一条 ask，或由显式后续 ask Decision 的 `supersedes_ref` 取代；绑定 Task 全部 done，或对象（context 对象、绑定 Task 覆盖的对象，或独立 question 的来源对象）closed / merged（含同对象 Delivery）后，关联 question 标为 moot、不再 pending，迟到回复只作历史；未 moot 的 linked ask 继续 pending。返工或续接只有在 Assistant 判断需要继续后，才以新 Decision 引用同一 Task，再由 service 调 `start`（Task 上仍有活跃 agent 时改调 `switch` 替换它，使 `running → needs-you → running` 成立）；Accept / Close / drop / finalization 不生成新 Decision。公开 `collie task` 子命令只有 `add / list / show / edit / start / status / ready / accept / done / rm / config / switch`。`collie decision deliver` 只重试仍具 current valid approval ask 和精确结构化 final Reply 授权的 `emit_command`。

service 自己跑 tick / revive / scheduler，由 `collie service tick` 触发。Chat 只使用 `collie` CLI；`/inbox`、`/deliver` 是 CLI 包装的本地 service 路由，不是对外 ingress。

---

## 11. 配置

Role / Playbook 的来源、优先级、系统固定规则和 Settings 细节见 [`SETTINGS.md`](SETTINGS.md)。

加载层级：

```text
system fixed roles
  assistant / driver

user config
  ~/.config/collie/roles
  ~/.config/collie/playbooks
  ~/.config/collie/assistant.json
  ~/.config/collie/settings.json
  ~/.config/collie/sources.json
  ~/.config/collie/workspaces.json
```

规则：

- `assistant` / `driver` 的定义不可覆盖；只允许配置 runner（agent / model / effort / permission）。
- 所有用户级 role / playbook 都在 `~/.config/collie/`，可编辑和新增。
- Task 记录实际使用的 role / playbook 文件。
- 未知 role / playbook fail closed。
- repo 不能自动提高 driver / role agent 权限。
- Event payload 不能选择 role / playbook。
- Task 锁定 playbook name / version。

---

## 12. 不变量

1. 一个 space 一个 Assistant。
2. 一个 task 一个 driver。
3. role agent 不是第二个 driver，也不是第二个 task。
4. Playbook 是 driver 的编排 prompt。
5. AssistantResult 至少含 decision / request / message 之一；`request` 是一条只带一个 `ask` action 的 Decision；service 直接追加 Decision（ask Decision 也作为 Decision 追加），只 dispatch Decision actions，message 仅用于 Chat。
6. Decision 是不可变判断：dispatch / continuation / delivery / noop，或唯一的一个 `ask` action；Accept / Close / drop / finalization 不是 Decision action。
7. 问人是一条 ask Decision，没有独立的 Request fact；所有 Suggestions 仅 render-time 存在且不持久化。
8. Task 是唯一执行生命周期；Settled = Task `done` 且没有 current pending ask。
9. Task finalization 不代替人写 Reply 或取代 linked asks；只有显式 final non-later 结构化 Reply 或显式 superseding ask Decision 才能结算；绑定 Task 全部 done 或对象（context 对象、绑定 Task 覆盖的对象，或独立 question 的来源对象）closed / merged 时 question 标为 moot、不再 pending，迟到回复只作历史。
10. role agent 完成不自动推进 Task。
11. `ready` 不是 `done`；普通 ready 验收不需要问人，Card `ack` 不是 Reply、Accept 或授权。
12. Assistant 只看 task-level receipt。
13. Task facts 是唯一执行事实源。
14. 人保留最终裁决权；高风险执行要求 current、unsuperseded、未 snooze 且有效的 approval ask，以及匹配原 action_ref 的结构化 final Reply。
15. 事件一律新建一轮 Task，不续接；同一对象上不允许两个 running Task。review 的交付带 verdict：`fail` 由 service 直接收成 `done`，`pass` 留在 `ready`。
15. 续接追加新 Decision 并复用同一 Task，不写同 ID revision。

---

