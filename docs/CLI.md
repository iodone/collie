# Collie CLI

> Agent 启动时读取的精简契约在 `~/.config/collie/skills/cli/SKILL.md`；本文是完整人工手册。

`collie` is the only public runtime command surface. Task commands are executed by CollieService through its private adapter, which callers never invoke directly. A state-changing command fails when the service is unavailable and never falls back to a direct adapter write. Every `ready` creates one durable Receipt keyed by `task_ref + ready_at`, with independent records for repeated rounds.
service 的本地 HTTP 路由（`/ticket`、`/decision`、`/v1/collaboration`）是实现细节，不给 Coordinator 或外部客户端直接使用。

## 1. 安装位置

安装器把 CLI 写到：

```text
~/.local/bin/collie
~/.config/herdr-app/bin/collie
```

`collie` 自身带两个通用参数：

```text
--root <dir>       隔离的 HOME，用于测试安装
--state-dir <dir>  Ledger / queue / socket 所在目录
```

默认 `--root` 是当前 HOME，默认 state 是 `~/.local/state/collie`。

## 2. 命令总览

除安装、升级、doctor、service 进程控制，以及 alert / feedback / secret 的本地安全操作外，所有运行期命令都经过 service。内部 Task adapter 不是公开调用入口；service 不可用时状态变更命令失败，不回退直连。

| 命令 | 用途 |
|---|---|
| `collie roles list` | 读取当前 Role / Playbook registry |
| `collie roles reload` | 让 service 重新读取 Role / Playbook 文件 |
| `collie ticket create` | 从 title + brief 创建 Ticket 和 spawn Decision |
| `collie ticket adopt` | 给已有 task 补一条持久 Decision |
| `collie ticket show` | 由 service 返回 Decision、Task 与 Receipt 的一致投影 |
| `collie decision commit` | 提交一个已经判断好的 Decision JSON |
| `collie decision answer` | 回答 waiting Card，支持 accept / rework / archive / drop / later |
| `collie decision run` | 立即执行一个 open Todo；已有 Task 时启动同一 Task |
| `collie decision archive` | 归档任何尚未 settled 的 Decision，并终结其已有 Task |
| `collie decision deliver` | 重试一个已授权 Decision 的 `emit_command` |
| `collie task add/list/show/edit/start/status/ready/accept/done` | 由 service 统一读取或推进四态 Task；不提供其他子命令 |
| `collie intake event` | 以 native Event client 身份调用 `/v1/ingress` |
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
  --project <project> \
  --playbook bug-fix
```

参数：

- `--space`：协作 space
- `--title`：任务标题
- `--brief`：brief 文件路径、`-`（stdin），或直接内联文本
- `--kind`：`build` | `review` | `verify`
- `--project`：可选，space 下的 project
- `--playbook`：可选，必须来自 `collie roles list`

行为：

```text
humanMessage()
  → coordinate()
  → 一个 spawn_task Decision
  → 内部 Task adapter add/start
```

stdout 是 JSON：

```json
{
  "decision_id": "dc_...",
  "ticket_ref": "COLL-42"
}
```

一个命令只创建一个 Decision 和 task。标题或 brief 不合法时返回非零退出码，stderr 是错误原因。

### 3.3 `collie decision commit`

```sh
collie decision commit \
  --space <space> \
  --file /tmp/decision.json \
  --turn-id turn-123
```

`--file -` 从 stdin 读。文件是 `urn:collie:decision:v1`：

```json
{
  "state": "settled",
  "why": "这次问题只需要状态说明",
  "actions": [],
  "settled": {
    "at": "2026-11-24T00:00:00Z",
    "by": "coordinator",
    "outcome": "dropped"
  }
}
```

service 会：

- 写一条 human Message；
- 调 `coordinate()` 校验 schema；
- 固定 `id`、`key`、`space`、`event_ref`、`occurrence` 等身份字段；
- 执行 `spawn_task`，或把 `waiting` 投影成 Card。

`--turn-id` 用于幂等重试；同一个 turn id 只落一次。

### 3.4 `collie decision answer / deliver`

```sh
collie decision answer --decision dc_... --option accept
collie decision answer --decision dc_... --option rework --note "..." --file path --line N
collie decision answer --decision dc_... --option archive
collie decision answer --decision dc_... --option drop
collie decision answer --decision dc_... --option later --snooze 2026-11-18T09:00:00Z
```

所有 Card answer 都经过这个公开 CLI 和 service `/answer`，不再使用独立的 `collie-answer` helper。`rework` 必须提供 note；`later` 可带 snooze 时间。

#### Retry delivery

```sh
collie decision deliver --decision dc_...
```

当 Decision 含 `emit_command`，并且人在 Card 上选择 accept 后，service 会自动 delivery。
如果 delivery 失败，使用此命令重试。

### 3.5 `collie decision run / archive`

```sh
collie decision run --decision dc_...
collie decision archive --decision dc_...
```

`run` 接受 `state=open` 的 Todo，对已有 Task 直接 `start` 同一个 Task，不唤醒 Coordinator、不重复 spawn；尚无 Task 时只支持预算耗尽的 Decision，并重新进入 Coordinator。`archive` 接受任何尚未 settled 的 Decision，对已有 Task 执行 `done`，再把 Decision 结算为 `archived`。其它护栏与 playbook 不变。

### 3.6 `collie ticket show`

```sh
collie ticket show --decision dc_...
collie ticket show --ticket COLL-42
```

输出 Decision 的 Ticket 投影：

```json
{
  "decision_id": "dc_...",
  "state": "open",
  "space": "...",
  "ticket_ref": "COLL-42",
  "project": "collie",
  "playbook": "feature",
  "kind": "build",
  "why": "新建 ticket：..."
}
```

### 3.7 `collie ticket adopt`

```sh
collie ticket adopt \
  --space <space> \
  --task <task-ref> \
  --folder <repo-folder> \
  --kind review
```

用于已经由 `collie task` 直接创建、但没有 Decision 的 orphan task。
它补一条不 spawn 的 Decision，让 Inbox 能继续投影，不会重复派工。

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
| `collie task done <task>` | drop / finalization → `done`；由 service 调用 |

所有 `<task>` 都使用 canonical Task ref（例如 `COLL-42`）；spawn / adopt / Receipt / Artifact 全链路不使用 key 或 id 兼容回退。`collie task` 将九个子命令统一交给 service，service 再调用私有 adapter。公开命令的单一清单是 `protocol/task-commands.json`；`collie task ... --help` 在本地打印 usage，不进入 service。未传 `--folder` 时 CLI 补当前目录，保证 service 在正确的项目目录解析 Task。

`ready` 是每轮交付的幂等边界：service 以 `task_ref + ready_at` 防止重复 Receipt，adapter 已成功但 Receipt 未提交时可重试补齐。orphan Task 在状态变更前先 adopt；`list / show` 不产生隐式状态变化。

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

Coordinator 或人选择 accept / drop 后由 service 终结 Task；选择 rework 时，service 对同一 Task 调用 `start`。`start` 也用于 terminal 已移除的 stopped-running Task 原地恢复，不新建 Task。`drop` 是 Card 选项，不是 `collie task` 子命令。merge / comment / close 由 playbook / Decision delivery 控制，与 Task accept 无关。

Receipt 按 Task ref 关联，记录每次 ready 的 summary、details 和 proof refs；Ticket 的独立 Receipts tab 读取这些交付回执，不根据日志或发布时间推断归属。

## 5. Artifact 与 Secret 边界

`collie artifact` 的 publish / update / list / show / export / rm 统一交给 service 的 `/artifact` 接口，由私有 runtime adapter 执行；`--on <machine>` 通过该机器的 service 执行。Artifact 与 Receipt / Proof 的关联由 service 维护。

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
如果 payload 已经是完整 Collie Event，原样使用；否则由 `intakeEvent` 生成 Event shell，正文写入：

```text
~/.local/state/collie/intake/ev_*.json
```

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
- `service status`：只读 `/health`，返回 `ok`、pid、uptime、state dir。
- `doctor`：只检查安装完整性，不代表运行正常。
- `update`：按 manifest 更新；本地修改会保留为 `.new` 并让 doctor 报红。

## 8. 输出与错误约定

- 大多数命令 stdout 是 JSON 或 JSONL；`collie task` 的输出由 service 返回的命令结果决定。
- 成功返回 0；参数、service、校验失败返回非零。
- 错误正文在 stderr；Coordinator 应把错误原文交回，不要根据聊天记忆伪造成功。
- 对外 ingress 只有 `/v1/ingress` 和 `/v1/in/<source>`；`collie intake event` 是 native client 的 CLI 包装。

## 9. 相关文档

- [ARCHITECTURE.md](ARCHITECTURE.md) — CLI 在系统中的位置与事件/chat 序列图
- [RUNBOOK.md](RUNBOOK.md) — 安装、排障、service 生命周期
- [SETTINGS.md](SETTINGS.md) — Role / Playbook / runner 配置
