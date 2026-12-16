# Collie CLI

> Agent 启动时读取的精简契约在 `~/.config/collie/skills/cli/SKILL.md`；本文是完整人工手册。

`collie` is the only public runtime command surface. Task commands are executed by CollieService through its private adapter, which callers never invoke directly. A state-changing command fails when the service is unavailable and never falls back to a direct adapter write. Every `ready` creates one durable Receipt keyed by `task_ref + ready_at`, with independent records for repeated rounds.
service 的本地 HTTP 路由（`/ticket`、`/deliver`、`/v1/collaboration`）是实现细节，不给 Coordinator 或外部客户端直接使用。

## 1. 安装位置

安装器把 CLI 写到：

```text
~/.local/bin/collie
~/.config/herdr-app/bin/collie
```

`--root` 是通用参数；`--state-dir` 只被直接问 service 的子命令接受（`status` / `service status` 只认 `--root`）：

```text
--root <dir>       隔离的 HOME，用于测试安装
--state-dir <dir>  Ledger / queue / api.json 所在目录
```

默认 `--root` 是当前 HOME，默认 state 是 `~/.local/state/collie`。

## 2. 命令总览

除安装、升级、doctor、service 进程控制，以及 secret 的本地安全操作外，所有运行期命令都经过 service（alert / feedback 走 `/alert`、`/feedback`）。没有内部 Task adapter 可以直连；service 不可用时状态变更命令失败，不回退直连。

| 命令 | 用途 |
|---|---|
| `collie roles list` | 读取当前 Role / Playbook registry |
| `collie roles reload` | 让 service 重新读取 Role / Playbook 文件 |
| `collie ticket create` | 从 title + brief 创建 Ticket 和不可变 spawn Decision |
| `collie ticket adopt` | 给已有 task 补一条引用该 Task 的不可变 Decision |
| `collie ticket show` | 由 service 返回关联 Decision、Task、Request 与 Receipt 的一致投影 |
| `collie coordinator commit` | 校验并提交 CoordinatorResult envelope（Decision / Request / chat message） |
| `collie reply` | 写入不可变人类 Reply；可用 `request_id` 回答独立 Request |
| `collie decision deliver` | 重试仍具 current valid Approval Request 和结构化 final Reply 授权的 `emit_command` |
| `collie task add/list/show/edit/start/status/ready/accept/done` | 由 service 统一读取或推进四态 Task；另有 `rm` / `config` / `switch`，共十二个子命令，其余动词一律拒绝 |
| `collie intake event` | 带 app key 把 Event POST 到 HTTP ingress API(`/v1/ingress`);没有 key 直接报错 |
| `collie api GET /apps`；`collie api POST /app` / `/app/rotate` / `/app/remove` | 管理可以发事件的 app;`create` / `rotate` 只打印一次明文 key |
| `collie api POST /source/poll`（body `{"name": "…"}` 可选） | 立刻读一个 source（或所有到点的 source）；外部事件只走轮询，没有 webhook 入站面 |
| `collie api GET /ingress` | 连接、source 与轮询计数 / 最近错误 |
| `collie status` | 查看 service / Herdr / Coordinator 概览 |
| `collie service status` | 只查 service 健康 |
| `collie service install/start/stop/uninstall` | 管理 service 生命周期 |
| `collie doctor` | 校验安装完整性 |
| `collie update` | 按 manifest 更新已安装文件 |
| `collie coordinator restart` | 由 service 接管 handoff 并原地重启 Coordinator agent |

## 3. Coordinator 命令

### 3.1 `collie roles list`

```sh
collie roles list
```

输出当前 registry：

- `roles`
- `playbooks`
- `directives`（system / config / defaults 路径）

Coordinator 在选择 playbook 前应先执行它，不要凭聊天记忆猜 playbook 名称。

### 3.2 `collie ticket create`

```sh
collie ticket create \
  --space <space> \
  --title "修复登录回归" \
  --brief - \
  --kind build \
  --repodir <repo-dir> \
  --playbook bug-fix
```

参数：

- `--space`：协作 space
- `--title`：任务标题
- `--brief`：brief 文件路径、`-`（stdin），或直接内联文本
- `--kind`：`build` | `review` | `verify`
- `--repodir`：可选，Task 运行的仓库目录
- `--playbook`：可选，必须来自 `collie roles list`

行为：

```text
humanMessage()
  → coordinate()
  → 一个 spawn_task Decision
  → service 自己的 task flow add/start（进程内）
```

stdout 是 JSON：

```json
{
  "decision_id": "dc_...",
  "ticket_ref": "COLL-42"
}
```

一个命令只创建一个 Decision 和 task。标题或 brief 不合法时返回非零退出码，stderr 是错误原因。

### 3.3 `collie coordinator commit`

```sh
collie coordinator commit \
  --space <space> \
  --file /tmp/coordinator-result.json \
  --turn-id turn-123
```

`--file -` 从 stdin 读。文件是 `CoordinatorResult` envelope，至少包含一个非空输出：

```json
{
  "decision": {
    "id": "dc_noop2026",
    "key": "human:turn-123",
    "space": "collie",
    "origin": "human",
    "event_ref": null,
    "case_ref": "ca_noop2026",
    "why": "该输入不需要 dispatch、continuation 或 delivery",
    "decided_by": "coordinator",
    "decided_at": "2026-11-24T00:00:00Z",
    "actions": [{ "kind": "noop", "risk_tags": [] }]
  },
  "request": null,
  "message": null
}
```

独立 Question Request 不需要伪造 Decision：

```json
{
  "decision": null,
  "request": {
    "kind": "question",
    "request_id": "req_scope01",
    "prompt": "这次修改应保持哪个接口兼容？",
    "context_ref": "ca_scope01"
  },
  "message": null
}
```

service 会：

- 校验 `--space`、完整 CoordinatorResult schema、来源引用和 action guard，确保 `decision`、`request`、`message` 至少一个非空；
- 直接追加 envelope 中有效的不可变 Decision 和 / 或独立 Request，只 dispatch Decision actions；Request 永不嵌入 Decision；
- 允许 headless Event 与交互 Chat 都提交 `decision=null` 的 Question Request；自然语言 `message` 只允许 Chat，Event 必须为 null；
- 为 Decision 中需要高风险授权的精确 action 创建独立 Approval Request；
- 对 noop 判断不创建 active Work，也不发送通知；只有实际新 Task 或可行动 Request 才通知。

Decision 只表示 dispatch / continuation / delivery / noop 判断，不包含 Question、Approval、Request、Card、Accept / Archive / drop / finalization 或其状态。Coordinator 需要业务提问时填写独立 `request`；只需要自然语言回答时仅在 Chat 填写 `message`。

Coordinator invocation 是 CollieService 内部实现。只有完整 envelope 校验通过后才追加输出；调用等待、失败和重试都不创建 Decision、Request、Todo 或 Inbox Work，也不存在输出前 pending Todo 投影，重试引用来源 Message / Case。`--turn-id` 用于整个 envelope 的幂等重试，同一个 turn id 只落一次。

### 3.4 `collie reply / collie decision deliver`

回答独立 Question Request、批准 Approval Request，或 snooze 一个 Request：

```sh
collie reply \
  --request-id req_question_... \
  --message "采用方案 B，并保留现有接口" \
  --turn-id turn-124

collie reply \
  --request-id req_approval_... \
  --option accept \
  --turn-id turn-125

collie reply \
  --request-id req_snooze_... \
  --option later \
  --snooze 2026-11-18T09:00:00Z \
  --turn-id turn-126
```

普通 ready Task 不需要 Request；可直接接受交付、归档 Task，或发送自由文本 steering：

```sh
collie reply \
  --task COLL-42 \
  --receipt rc_... \
  --option accept \
  --turn-id turn-127

collie reply \
  --task COLL-42 \
  --option archive \
  --turn-id turn-128

collie reply \
  --task COLL-42 \
  --receipt rc_... \
  --message "继续修改：补充边界条件检查" \
  --turn-id turn-129
```

Request 是独立、不可变的人类输入请求，包含 `kind: question | approval`、稳定 `request_id`、prompt、可选 `context_ref`、Task / Receipt refs、`action_ref` 和 `supersedes_ref`。`context_ref` 指向 UI 用于推导建议的不可变来源 facts。Question Request 可以不关联 Task 或 Decision；Approval Request 必须以不可变 `action_ref` 指向 Decision 中精确的 guarded action。Request 不是 Decision action，也不保存 reply options 或 Suggestions。

Reply 是不可变的人类 Message，字段包括可选的 `request_id`、`task_ref`、`receipt_ref`、`option`、`message`、`snooze_until` 和幂等 `turn_id`。回答 Request 时携带匹配的 `request_id`；普通 Task steering 不需要 `request_id`。`later` 是带 `snooze_until` 的 Reply，到期后同一 Request 重新成为 pending。

Inbox active items 来自 Task 和 pending Requests。匹配 `request_id` 且携带非 later option，或包含实质回答内容的 Reply 是 final Reply；`later` 只记录 snooze，不是 final。Pending Request 是没有 final Reply、未被后续 Request 的 `supersedes_ref` 取代，且当前时间已晚于所有 later Replies 中最新的 `snooze_until`（没有 later 则立即 pending）的 Request。snooze 到期后同一 Request 重新 pending，即使 later Reply 仍存在。

orphan Task 和没有 Task 或 Decision 的有效 Question Request 都保持可见；Coordinator 调用等待、noop、内部失败和已取代历史不创建 active Work。Settled 必须同时满足 Task `done` 和没有 current pending Request；仅 Task done 但仍有 pending Request 时不是 Settled。

所有 Suggestions（包括 Accept / Reply / Archive 和 Request custom choices）都只在 render-time 根据当前 Task / Request context 生成，不是 Decision，不持久化，也不是固定 options 或可执行 choice contract。无论是否展示 Suggestions，人都可以发送自由文本 Reply。点击 Reply 本身不创建 Decision；只有后续 Coordinator 判断需要 dispatch、continue 或 deliver 时才追加 Decision。

Accept 只对 `ready` Task 执行 `ready → done`，Task ready + Receipt 直接提供 Accept / Reply / Archive suggestions，无需先创建 Request。Accept / Archive 都由 human Reply 与 Task `done` facts 表示，不创建 Decision。Task finalization 不隐式解决或取代 linked Requests；只有显式 final non-later Reply 才回答 Request，或由显式后续 Request 的 `supersedes_ref` 取代。未如此处理的 linked Request 继续 pending，因此 Task done 也不能投影 Settled。需要返工或续接时，Coordinator 可创建引用同一 Task 的新 Decision，并可带 `supersedes_ref`；不改写原 Decision，也不新建重复 Task。

Card 只是 Task、Request、Reply、Receipt、Delivery、live-agent 事实和 UI Suggestions 的无状态渲染。展开或本地关闭 Card 不写入回复，也不改变授权或 Work。高风险授权只能由 service 校验 current、unsuperseded、未 snooze 且有效的 Approval Request，以及匹配 `request_id` 和原 `action_ref` 的结构化 final Reply 后成立，不能来自 Card 状态、Suggestion 或自然语言推断。对 superseded 或 snoozed Request 的 late Replies 只保留为历史，绝不执行 guarded action。

#### Retry delivery

```sh
collie decision deliver --decision dc_...
```

当不可变 Decision 含 `emit_command`，service guard 为其精确 action 创建 Approval Request。只有 Approval Request 仍 current、unsuperseded、未 snooze 且有效，并收到通过 `request_id + action_ref` 校验的结构化 final Reply 后，service 才自动 delivery。失败时该命令只重试同一已授权 `emit_command`，并在重试时重新确认同一授权仍有效；不会重新解释授权、修改 Decision 或推进 Task。对 superseded 或 snoozed Request 的 late Replies 仅是历史，不能触发 delivery。merge / comment 等结果来自独立 Delivery facts，Task `done` 不隐式交付或关闭 PR。

### 3.5 `collie ticket show`

```sh
collie ticket show --decision dc_...
collie ticket show --ticket COLL-42
```

输出 Decision 的 Ticket 投影：

```json
{
  "decision_id": "dc_...",
  "space": "...",
  "ticket_ref": "COLL-42",
  "task_ref": "COLL-42",
  "task_state": "running",
  "project": "collie",
  "playbook": "feature",
  "kind": "build",
  "why": "新建 ticket：...",
  "decided_by": "coordinator",
  "decided_at": "2026-11-24T00:00:00Z"
}
```

### 3.6 `collie ticket adopt`

```sh
collie ticket adopt \
  --space <space> \
  --task <task-ref> \
  --folder <repo-folder> \
  --kind review
```

用于已经由 `collie task` 直接创建、但没有 Decision 的 orphan task。它追加一条不 spawn、引用同一 Task 的不可变 Decision，补充判断来源与业务上下文，不会重复派工。adopt 前 orphan Task 也保持在 Inbox 可见。

## 4. Task 命令

`collie task` 是公开的原子任务命令面，由 CollieService 通过私有 Task adapter 执行。公开子命令只有：

| 命令 | 状态变化 / 用途 |
|---|---|
| `collie task add <title> [--prompt <brief>]` | 创建 `todo` Task |
| `collie task list [--json]` | 列出 Task |
| `collie task show <task> [--json]` | 读取一个 Task 的执行事实 |
| `collie task edit <task> [--title ...] [--prompt ...] [--prompt-file ...] [--depends-on ...] [--start-notes ...] [--finish-notes ...]` | 修改 Task；agent / model / effort / base / branch 等执行选项由 Coordinator 使用 |
| `collie task start <task>` | `todo → running`；rework 时也用于 `ready → running`，并重启 terminal 已移除的 stopped-running Task；始终复用同一 Task |
| `collie task status <task> "<progress>" [--done 40] [--left 5m]` | 更新 `running` Task 的进度，不改变状态 |
| `collie task ready <task> --summary "..." --details "..." --proof "..."` | `running → ready`，提交通用 receipt |
| `collie task accept <task>` | 仅 `ready → done`；接受交付，不执行 merge、PR 或其他 delivery |
| `collie task done <task>` | Archive / finalization → `done`；由 service 调用 |
| `collie task rm <task>` | 删除 Task |
| `collie task config [--prefix X]` | list 的 id 前缀 |
| `collie task switch <task>` | `running/ready` 换一个 agent |

`<task>` 可以是 canonical ref（`COLL-42`），也接受 `4`、`#4`、`hat-4` 与 `<slug>#4`（`kernel/task-ref.ts`）；Receipt / Artifact / Reply 里记录的是 canonical ref。`collie task` 将十二个子命令统一交给 service，service 再调用私有 adapter。公开命令的单一清单是 `protocol/task-commands.json`；`collie task ... --help` 在本地打印 usage，不进入 service。未传 `--folder` 时 CLI 补当前目录，保证 service 在正确的项目目录解析 Task。

`ready` 是每轮交付的幂等边界：service 以 `task_ref + ready_at` 防止重复 Receipt，adapter 已成功但 Receipt 未提交时可重试补齐。orphan Task 在状态变更前先 adopt；`list / show` 不产生隐式状态变化。恢复扫描遇到 `progress.advanced=false` 的非推进重复 Receipt 时，只保留 Receipt 用于去重；它不得移除 ready 验收 Work、接受 Task 或清除 active Work。普通 ready 验收由 Task + Receipt 直接推导，不需要 Request。

`summary`、`details`、`proof` 都是 `ready` 的必填交付字段；`proof` 必须是可核验引用。review / verify 是 playbook 编排的 role agent 活动，不是 Task 命令、字段或 `ready` gate。

Receipt 查询投影附带 `number`：按 Ledger 的全局写入顺序从 1 编号，按 Task 过滤或按时间倒序展示时都不重新编号。`received_at` 是 Receipt 的生成时间；Ticket 详情和 Receipts tab 统一展示这两个字段。

```sh
collie task list --json
collie task show COLL-42 --json
collie task status COLL-42 "正在修复测试" --done 40 --left 5m
collie task ready COLL-42 \
  --summary "登录回归已修复" \
  --details "更新会话校验并补充回归检查" \
  --proof "art-login-proof-a1b2"
```

人选择 Accept / Archive 后，service 写入对应 human Reply 并将 Task 推进到 `done`；Accept 仅允许 `ready → done`，Archive 可将非 done Task 推进到 `done`，两者都不要求先创建 Request 或新 Decision。finalization 不隐式解决或取代 linked Requests；只有显式 final non-later Reply 或显式 superseding Request 才能改变其 pending 状态。Task done 但仍有 current pending Request 时不投影 Settled。选择返工或继续执行时，人的 Reply 本身不创建 Decision；Coordinator 判断需要继续执行后才追加引用同一 Task 的新 Decision，再由 service 调用 `start`。`ready → running` 和 stopped-running 恢复都复用原 Task ref。高风险动作要求 current、unsuperseded、未 snooze 且有效的 Approval Request，以及匹配 `request_id + action_ref` 的结构化 final Reply，不能由 Task accept 代替。merge / comment / close 由 playbook / Decision delivery 控制并记录 Delivery facts，与 Task accept 无关。

Receipt 按 Task ref 关联，记录每次 ready 的 summary、details 和 proof refs；Ticket 的独立 Receipts tab 读取这些交付回执，不根据日志或发布时间推断归属。

## 5. Artifact 与 Secret 边界

`collie artifact` 的每个命令（publish / update / list / where / show / export / guide / new / link / open / rm / pack / pull / note / picture / convert / --version）都由 service 的 `/artifact` 接口自己回答，运行期不 spawn 解释器；Python adapter 只作参考留在仓库里。`--on <machine>` 在对端执行 `collie artifact …`，所以**对端装的必须是当前版本的 Collie**（见 SERVICE-STRUCTURE §8「跨机器」）。Artifact 与 Receipt / Proof 的关联由 service 维护。

Secret vault 保持独立安全边界：`collie secret set / rm / run` 在本地保护秘密值，不把秘密值纳入普通业务状态流。紧急通知使用 `collie alert`，产品问题反馈使用 `collie feedback`。

## 6. Event Ingress

### 6.1 `collie intake event`

```sh
collie intake event --file payload.json --space <space>
```

或 stdin：

```sh
collie intake event --file - --space <space> < payload.json
```

CLI 会把 payload POST 到 service 的 `/v1/ingress`。
如果 payload 已经是完整 Collie Message，原样使用；否则由 `intakeEvent` 生成 Message 外壳，正文写入：

```text
~/.local/state/collie/intake/ev_*.json
```

**身份是对象加版本，不是投递。** `key` 恒等于 `object.id @ revision.value`，`id` 由 `source + key` 推导，所以：

- payload 必须带 `revision: {kind, value}`；不带就拒收——没有版本，Collie 分不清重投和更新。
- payload 可以用 `object: {kind, id, url}` 直接指名对象；不指就退回 `subject`（`kind: "none"`）。
- `native_id` / `key` 不再是身份，也**不进正文**：同一对象同一版本换一个投递 id 重投，是 `duplicate`，不是新 Case。
- 同一身份带不同正文也是 `duplicate`：正文按自己的 digest 落盘，第一次的正文不会被覆盖，drift 记成一条 fyi 通知。
- `change` 说明这一次变了什么：声明 `change: {action, fields}`，或给 webhook 的 `action` / `changes`；都没有就写 `unknown`（来源知道但没说）。
- 对象事实 `state` / `author` / `draft` / `milestone` / `merge_status` 声明了就带，没声明就是 `null`（这个来源不知道）；`labels` 没声明就是空数组；`assignees` / `reviewers` 没声明是 `null`（来源不知道），确认为空时才是 `[]`。
- envelope **不能**指定 Task 运行的目录：`repodir` 来自 source 的 `repo_dirs` 或 Coordinator，sender 写的会被忽略。

可选 bearer token：

```sh
collie intake event \
  --file payload.json \
  --space <space> \
  --token-env COLLIE_INGRESS_TOKEN
```

## 7. 运维命令

```sh
collie status
collie service status
collie service install
collie service stop
collie service start
collie doctor
collie update --yes
collie coordinator restart <terminal>
```

- `status`：service、Herdr core、app、Coordinator 概览。
- `service status`：只读 `/health`，返回 `ok`、`service`、`pid`、`uptime_ms`、`state_dir`。
- `doctor`：只检查安装完整性，不代表运行正常。
- `update`：按 manifest 更新；本地修改会保留为 `.new` 并让 doctor 报红。

## 8. 输出与错误约定

- 大多数命令 stdout 是 JSON 或 JSONL；`collie task` 的输出由 service 返回的命令结果决定。
- 成功返回 0；参数、service、校验失败返回非零。
- 错误正文在 stderr；Coordinator 应把错误原文交回，不要根据聊天记忆伪造成功。
- 对外 ingress 只有 `/v1/ingress`，而且**只走 HTTP**：Collie 只有一个 HTTP API（端点写在 `state/api.json`），命令路由与 ingress 都在上面，没有 Unix socket。每次 ingress 调用都要 `Authorization: Bearer <app key>`，没有 key 一律 401；命令路由不需要 key。
- `collie intake event` 是 native client 的 CLI 包装；外部系统的事件由 service 拉取，没有定时轮询：一次拉取由 `POST /source/poll` 触发（设置页的 Poll now，或 `collie api POST /source/poll`）。
- 当前格式只支持不可变 Decision / Request / Reply 和四态 Task。旧 Decision `open / waiting / settled`、`Decision.settled`、Decision 内嵌 ask / Request / Card、持久化 Card answer 及旧 Decision 生命周期命令格式均不受支持；没有迁移、dual-read、dual-write、回退或其他兼容层。旧状态的清理或废弃是启用当前版本前的运维操作，不属于本命令面。

## 9. 相关文档

- [ARCHITECTURE.md](ARCHITECTURE.md) — CLI 在系统中的位置与事件/chat 序列图
- [RUNBOOK.md](RUNBOOK.md) — 安装、排障、service 生命周期
- [SETTINGS.md](SETTINGS.md) — Role / Playbook / runner 配置
