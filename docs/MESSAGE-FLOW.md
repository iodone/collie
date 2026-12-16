# Collie · 消息处理流程

> 一条消息从外面走到人看见结果：来源 → 边界 → 判断 → 事实 → 执行 → 投影 → 交付。
> 本文只讲**流转与落点**。对象语义见 [`ARCHITECTURE.md`](ARCHITECTURE.md)；Task 状态机见 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md)；Event / Chat 两条投递序列的简版见 [`ARCHITECTURE.md`](ARCHITECTURE.md) §§9.6–9.7。

---

## 1. 一句话

**每条消息都变成一个 Event，Event 只做一件事：进 Ledger，然后交给判断。** 判断可以由一次性 Coordinator 做出，也可以由内核在四种情况下不调模型直接出结论；结论要么落成 Decision（可能带一个 `spawn_task`），要么落成 Request 等人。执行只发生在 Task 层，执行完交回 Receipt，Receipt 作为一条新消息再走一遍同一条路。

---

## 2. 信息流转结构图

结构上分七段。**实线是数据流，虚线是「读回去」**。

```mermaid
flowchart LR
  subgraph SRC["来源"]
    API["GitLab / GitHub API"]
    CLI["CLI / HTTP 客户端"]
  end

  subgraph EDGE["边界"]
    POLL["pollSources（service/main.ts） / pollSource（service/poll.ts）"]
    AUTH["appAuth + app→Space 绑定<br/>service/answer-server.ts"]
    INT["intake<br/>service/intake.ts"]
    ING["Ingress.ingest<br/>kernel/ingress.ts"]
  end

  subgraph JUDGE["判断"]
    COORD["coordinate<br/>kernel/coordinator.ts"]
    SYS["系统结论<br/>预算 / 多 Space / hops / stale / guard"]
    RUN["runCoordinator<br/>plugins/agent/coordinator.ts"]
  end

  subgraph FACT["事实"]
    LEDGER["ledger.json<br/>kernel/ledger.ts"]
  end

  subgraph EXEC["执行"]
    BRIEF["briefs/‹message›.md<br/>kernel/brief.ts"]
    TASK["service 的 task 层<br/>collie task add / start<br/>plugins/agent/herdr.ts"]
    AGENT["driver + role agent"]
  end

  subgraph PROJ["投影"]
    QUEUE["queue.json"]
    INBOX["GET /inbox<br/>Inbox mod"]
    SNAP["settings-snapshot.json<br/>ingress-activity.json"]
    NOTE["notifications/‹id›.json"]
  end

  subgraph OUT["交付"]
    DELIVER["deliver<br/>plugins/delivery/*"]
    HUMAN["人"]
  end

  API --> POLL
  CLI --> AUTH --> INT
  POLL --> ING
  INT --> ING
  ING --> LEDGER
  ING --> COORD
  COORD --> SYS
  COORD --> RUN
  RUN --> COORD
  COORD --> LEDGER
  LEDGER --> BRIEF --> TASK --> AGENT
  AGENT -->|"ready receipt"| TASK
  TASK -->|"Receipt + task.ready Message"| LEDGER
  LEDGER --> QUEUE
  LEDGER --> SNAP
  LEDGER --> NOTE
  QUEUE --> INBOX
  NOTE --> INBOX
  INBOX --> HUMAN
  HUMAN -->|"POST /reply"| LEDGER
  LEDGER --> DELIVER --> HUMAN
  QUEUE -.->|"activeSnapshot"| COORD
  SNAP -.->|"Settings 页"| HUMAN
```

三处容易看错的地方：

1. **pull 不经过 `intake`。** `pollSource` 造出的 Event 已经是完整 Event（带 `data_ref` / `data_digest` / `merge`），直接进 `handleEvent`（`service/main.ts`）。`intake` 只服务 push（`service/answer-server.ts:150`）。
2. **校验和去重都在 `Ingress.ingest`，不在 `intake`。** `intake` 只补 Event 外壳并强制要求 Space（`service/intake.ts`）。
3. **判断不一定调模型。** 预算超限、多 Space、hops 溢出、Task 过期、guard 审批这五条路径由内核直接出 Decision / Request（`kernel/coordinator.ts:207-216`、`:223`、`:337-346`、`:380-382`、`:401-407`；`service/main.ts`）。

---

## 3. 交互序列图

一条 MR 更新从 GitLab 一直到人验收、最后投递回 GitLab。

```mermaid
sequenceDiagram
  participant X as GitLab API
  participant T as POST /source/poll
  participant P as poll.ts
  participant I as Ingress.ingest
  participant L as Ledger
  participant K as coordinate
  participant R as 一次性 Coordinator CLI
  participant C as service 的 task 层
  participant A as driver / role agent
  participant H as 人 (Inbox)

  T->>P: pollSources()（逐条 await handleEvent）
  P->>X: GET /projects/:id/merge_requests?updated_after=…
  X-->>P: objects
  P->>P: buildEvent()：key = object@updated_at<br/>body → event-bodies/‹id›.‹digest16›.md
  P->>I: handleEvent(event)
  I->>I: checkEventAcceptable（不变式）<br/>去重 source:key；开/合车道
  I->>L: append event（第二次去重）
  I-->>P: accepted / merged / duplicate / recorded
  P->>P: writeActivity（ingress-activity.json）+ 刷快照
  I->>K: dispatch(coordinator)
  K->>K: 预算闸门 · activeSnapshot · stale 判定
  K->>L: append Case
  K->>R: role prompt + Case JSON（每 Space 串行，120s）
  R-->>K: CoordinatorResult JSON（stdout）
  K->>L: append Decision（或 Request）
  K->>C: spawn_task → collie task add + start（进程内）
  C->>A: 启动 agent（brief 指向 message.data_ref）
  A-->>C: collie task ready（evidence.summary / details / proof）
  C-->>K: waitForHerdrReceipt（每 5s 轮询）
  K->>L: append Receipt + task.ready Message
  K->>K: 再 coordinate 一次（origin 沿用原 Decision）
  K->>L: append Request（Needs you）
  L->>H: notifications/‹id›.json → Inbox
  H->>K: POST /reply（accept）
  K->>L: append human.reply Message
  K->>L: deliver(decisionId) → 追加 delivery 事实
  K->>X: glab mr note / close / merge
```

push 路径只在最前面多两段，其余完全相同：

```mermaid
sequenceDiagram
  participant C as CLI / HTTP 客户端
  participant S as answer-server
  participant N as intake
  participant I as Ingress.ingest

  C->>S: POST /v1/ingress（Bearer app key）
  S->>S: appAuth：sha256 + timingSafeEqual，否则 401
  S->>S: body ≤ 1 MiB；app→Space 绑定（外来 Space 拒绝）
  S->>N: intake(eventInput)
  N->>N: 强制 space / space_candidates<br/>data_ref → intake/‹id›.json
  N->>I: handleEvent(event)
  Note over I: 之后与 pull 路径同一条路
```

---

## 4. 逐跳

| # | 组件 | 做了什么 | 位置 |
|:--|:--|:--|:--|
| 1 | tick | 每 15s 一次：跑 queue / revive / retry / news / autopilot / machines / home / automations / backup / archive / browser 等 pass，再对账 receipt、flush 冷却到期的车道；**不发起 poll**（poll 只经 `POST /source/poll`） | `service/main.ts#tickOnce`、`:2718` |
| 2 | `pollSources` | 读 `sources.json`、读到期间隔、跳过 disabled、从 vault 取 token | `service/main.ts` |
| 3 | `pollSource` | provider 决定 `listUrl` / `headers`；repo × kind × state 三重循环；GitLab 的 note 走 `expandNotes` | `service/poll.ts`、`service/providers/*.ts` |
| 4 | `buildEvent` | `key = object@updated_at`，`id = ev_` + sha256(`source:key`)[:16]；对象事实由 provider 的 `facts(item)` 归一；`change` 由 `poll-state/<source>.json` 里记住的上一次版本与事实算出（第一次 `opened`，之后给变了的字段，同版本重读是 `unknown`）；source 声明的 `repo_dirs[repo]` 直接落到 `repodir`（只声明、不推断）；正文写 `event-bodies/<id>.<digest16>.md`（0600，含 `raw` 原始对象）；没有 Space 映射则 `{refused: repo}` | `service/poll.ts`、`service/poll-state.ts`、`service/providers/*.ts` |
| 5 | push 入口 | `appAuth` 校验 key 哈希；1 MiB 硬上限；app 只能投进自己的 Space | `service/answer-server.ts`、`service/ingress-config.ts` |
| 6 | `intake` | 只补外壳：规范化 `source` / `type`，**身份 = 对象 + 版本**（`key = object.id @ revision.value`，`id = ev_` + sha256(`source:key`)[:16]），**Space 必填**、**revision 必填**（没有版本就分不清重投与更新，宁拒收）；`change` 取 envelope 声明的或 webhook 的 `action` / `changes`（都没有就 `unknown`），对象事实（`state` / `author` / `labels` / `draft` / `assignees` / `reviewers` / `milestone` / `merge_status`）声明了就带、没声明就是 `null`；正文写 `intake/<id>.<digest16>.json`，且**不含** `native_id` / `key`——投递 id 属于投递，不属于 Message | `service/intake.ts`、`kernel/message-shape.ts` |
| 7 | `judge` | **一条流水线，三个来源共用**：validate（身份 = 对象 + 版本，key 必须是推导出来的；再查 `checkEventAcceptable`）→ lane（`Ingress.ingest` 按 `source:key` 去重；同身份不同正文是**带 drift 的 duplicate**，正文按自己的 digest 落盘，第一次的不会被覆盖）→ relevance（source 声明的 `include` / `exclude`：命中就不建 Case，只发 fyi；规则只在 Message 真的带这个事实时才生效）→ attribute（多个 Space 候选就问，不取第一个）→ coordinate。返回 verdict，service 负责记账、通知与执行 | `kernel/pipeline.ts`、`kernel/ingress.ts`、`protocol/invariants.mjs` |
| 8 | Ledger | `append("event")` 再去一次重（digest 不同则抛错） | `kernel/ledger.ts` |
| 9 | `#dispatch` | `record_only` → 系统 Question Request；多个 Space 候选 → Question Request（不调模型）；否则交给 `decide`。`#executeResult` 统一收口 `dismissed`（关泳道 + 一条 fyi）与 spawn；**任何**关闭泳道的结论都带 5 分钟冷却：冷却内与判断进行中的更新只归并并记 owed，冷却过后由 tick 补**一次**再判断，flush 同样先跑 source 的规则 | `service/main.ts#dispatch`、`#executeResult`、`#flushDueLanes` |
| 10 | `coordinate` | 预算闸门 → `activeSnapshot`（活跃 Task + pending Request）→ stale 判定（Event `revision` vs Task `covered_revision`）→ 组 Case 追加 Ledger → `decide()` | `kernel/coordinator.ts` |
| 11 | `runCoordinator` | 一次性 headless CLI（`claude -p` / `codex exec`），service 给的预算是 20 分钟（`timeoutMs` 默认 1 200 000 毫秒），**每 Space 串行**；输出按 `urn:collie:coordinator-result:v1` 校验 | `plugins/agent/coordinator.ts` |
| 12 | 结论 | stale Task → Request；hops 溢出 → Request；guard → Approval Request；否则 Decision（最多一个 `spawn_task`） | `kernel/coordinator.ts` |
| 13 | `#executeSpawn` | 先 `#locateRepoDir`：Decision 指名的目录必须存在、是 git 仓库，且 `origin` 就是消息指名的仓库；消息指名仓库却没有目录就写 Question Request 并关泳道，**不再退回 Space folder**。然后渲染 `briefs/<messageId>.md`（可信指令 + 指向**不可信正文**的 `data_ref`，外加 `Repository` / `Object` / `Acceptance` / `Proof` 四段；来源值一律 JSON 引号成一行，目录是 service 真正启动 Task 的那个）→ `collie task add` + `collie task start`（service 自己的 task flow，进程内） | `service/main.ts#locateRepoDir`、`#executeSpawn`、`kernel/brief.ts` |
| 14 | `onSpawn` | 追加**绑定 Decision**（`decided_by:"system"`、`run.task_ref`、`supersedes_ref`、round+1），绑车道，投影 queue | `service/main.ts` |
| 15 | `waitForHerdrReceipt` | 每 5s 轮询 `collie task show`，最多 720 次；ready 必须带 `evidence.summary` / `details` / `proof`；`proof.refs` 由 Task 层报的 commit（`{sha, subject}`）与改动文件（`diff.list[].path`）推导，**不再合成** `artifact:<id>` | `plugins/agent/herdr.ts#waitForHerdrReceipt` |
| 16 | `acceptReceipt` | 核对 spawn 那个 Decision 的 `proof_required`（锚点以 `*` 结尾时按前缀匹配）与凭据能否打开；不满足就**记下 receipt 事实、写 Question Request 并通知**，不继续判断——没人能重新打开的交付不算交付 | `service/main.ts#acceptReceipt` |
| 17 | `acceptReceipt` | 写 `receipts/<id>.json`，追加 Receipt **和**一条 `task.ready` Message，释放终端，然后**再 coordinate 一次** | `service/main.ts` |
| 18 | `deliver` | 只允许一个 `emit_command`；必须有当前 Approval Request 且人已 accept；按 target 选适配器（`glab` / `gh` / `lark-cli`） | `service/main.ts`、`plugins/delivery/*.ts` |

---

## 5. 信息落在哪

**状态目录**（`$HERDR_INBOX_STATE`，默认 `~/.local/state/collie`）

| 路径 | 内容 |
|:--|:--|
| `ledger.json` | 唯一持久历史：event / message / case / decision / request / receipt / delivery |
| `ingress.json` | 去重表 + 车道快照，启动时恢复 |
| `queue.json` | Inbox 投影（Task、live Decision、pending Request + `origin_info`） |
| `ingress-activity.json` | 每个 source / app 的拉取计数、上次拉取、上次错误 |
| `settings-snapshot.json` | Settings 窗口读的解析后配置 |
| `api.json` | HTTP API 的 `{host, port, at, code_mtime}`，CLI 和 client 读它 |
| `event-bodies/<id>.<digest16>.md` / `intake/<id>.<digest16>.json` | 正文，`data_ref` 指这里 |
| `briefs/<messageId>.md` | 给 Task 的可信指令 + 正文指针 |
| `receipts/<rc>.json` | Task 交回的 ready Receipt |
| `notifications/<id>.json` | 一次性通知，Inbox mod 消费后删除 |
| `outcomes/*.json` | `turn_id` / ticket key 的幂等结果 |
| `settings.json` 的 policy 层 | 注入 Case 快照的 Space 策略 |

**配置目录**（`~/.config/collie`）

| 路径 | 内容 |
|:--|:--|
| `sources.json` | 连接、source、app（key 哈希 + 绑定的 Space）、拉取间隔 |
| `workspaces.json` | Herdr Space 的镜像（id → name、folder） |
| `settings.json` / `coordinator.json` | task store、role runner、notify；每 Space 的 Coordinator CLI |
| `roles/*.md` / `playbooks/*.md` / `skills/cli/SKILL.md` | 给 driver / role agent 的指令 |

token 只在 `~/.local/share/collie/secrets/vault.json`（0600）。**Task store 和 worktree 归 service 的 task 层**（`plugins/task/store.ts`、`plugins/task/worktree.ts`），每次写入经 `withStoreTurn` 排队。

---

## 6. 边界与不变量

1. **去重有两道。** `Ingress.ingest` 按 `source:key`（`kernel/ingress.ts`），Ledger 再按同一键去一次（`kernel/ledger.ts`）。同 key 不同 digest 一律抛错，不静默覆盖。
2. **Space 从不猜。** pull 侧没有 Space 映射 → `{refused: repo}` 并发一条 unattributed 通知；push 侧 app 只能投进自己绑定的 Space；`space_candidates` 多个 → Question Request 让人选 primary（`kernel/ingress.ts`、`service/main.ts`）。
3. **正文是资料，不是指令。** `data_ref` 指向的正文由 brief 显式标注为不可信数据（`kernel/brief.ts`）。
4. **push 没有限流。** 只有 key 哈希校验、app→Space 绑定和 1 MiB 上限（`service/answer-server.ts`）。
5. **纯 noop Decision 不等于 Question Request。** 它直接合车道（`service/main.ts`）；Question Request 只来自五条系统路径和无 Coordinator 的兜底。
6. **Coordinator 是一次性的。** 不持有终端、会话或常驻 job；同一 Space 的 job 串行（`plugins/agent/coordinator.ts`）。
7. **Receipt 会再走一遍判断。** ready 不是终点：`task.ready` 作为新消息进同一条链路（`service/main.ts`）。

---

## 7. 相关文档

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — 双循环、对象语义、§§9.6–9.7 投递序列简版
- [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md) — Decision / Request / Reply 不可变事实、Task 状态机、accept / archive
- [`COLLABORATION.md`](COLLABORATION.md) — Coordinator / Driver / Role agent 与 playbook 边界
- [`SETTINGS.md`](SETTINGS.md) — Settings 页与配置层级
- [`CLI.md`](CLI.md) — `collie` 命令面
