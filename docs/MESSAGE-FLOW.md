# Collie · 消息处理流程

> 一条输入从外面走到人看见结果：入口 → 判断 → Decision → Task → Receipt → 回到输入。
> 概念以 [`ARCHITECTURE.md`](ARCHITECTURE.md) §2 为准；本文只讲**流转与落点**。

---

## 1. 一句话

**每条输入都进同一个判断面。** 入口把它变成一条 Message；判断面决定它变成什么——Task、待确认的 Decision、投递，或者什么都不做。Task 执行完交回 Receipt，Receipt 作为一条新输入再走一遍同一条路。

---

## 2. 结构

```mermaid
flowchart LR
  subgraph SRC["入口（不是概念）"]
    POLL["poll<br/>service/poll.ts"]
    INT["intake<br/>service/intake.ts"]
    HUMAN["item / commit / reply<br/>collie CLI"]
    AUTO["automation"]
  end

  subgraph EDGE["边界"]
    ING["去重 · 归并 · 解析 space<br/>kernel/ingress.ts"]
  end

  subgraph JUDGE["判断面"]
    COORD["coordinate<br/>kernel/assistant.ts"]
    GATE["闸门<br/>预算 / hops / stale / 活跃 Task / guard"]
    AGENT["Assistant agent<br/>plugins/agent/assistant.ts"]
  end

  subgraph FACT["事实"]
    LEDGER["state.db · facts<br/>kernel/ledger.ts"]
  end

  subgraph EXEC["内循环"]
    TASK["Task · driver · role agent"]
  end

  subgraph VIEW["投影"]
    INBOX["Inbox<br/>kernel/projection.ts"]
  end

  POLL --> ING
  INT --> ING
  AUTO --> ING
  HUMAN --> COORD
  ING --> LEDGER
  ING --> COORD
  COORD --> GATE
  COORD --> AGENT
  AGENT --> COORD
  COORD --> LEDGER
  LEDGER --> TASK
  TASK -->|"Receipt"| LEDGER
  LEDGER --> INBOX
  INBOX --> H["人"]
  H --> HUMAN
```

三处容易看错：

1. **拉取不经过 `intake`。** poll 造出的输入已经是完整 Message，直接进判断面；`intake` 只服务推送。
2. **校验和去重在判断面的入口，不在适配器。** 适配器只补信封。
3. **判断不一定调模型。** 闸门命中时由判断面直接出结论（noop 或待确认的 Decision）。

---

## 3. 入口逐跳

| 入口 | 做了什么 | 位置 |
|:--|:--|:--|
| poll | provider 决定 `listUrl` / `headers`；repo × kind × state 三重循环；`key = 对象@updated_at`，`id = ev_` + sha256(`source:key`)[:16]；对象事实由 provider 归一；`change` 由记住的上一次版本算出（第一次 `opened`，之后给变了的字段）；source 声明的 `repo_dirs[repo]` 直接落到 `repodir`（只声明、不推断）；正文进事实的 `content`（含 `raw` 原始对象）；没有 Space 映射则拒绝 | `service/poll.ts`、`service/poll-state.ts`、`service/providers/*.ts` |
| intake | app key 校验；1 MiB 硬上限；app 只能投进自己绑定的 Space；身份 = 对象 + 版本（`key = object.id @ revision.value`）；**Space 必填**、**revision 必填**（没有版本就分不清重投与更新，宁拒收）；正文进事实的 `content`，且**不含** `native_id` / `key`——投递 id 属于投递 | `service/intake.ts`、`service/answer-server.ts`、`kernel/input-shape.ts` |
| `collie inbox create` | 发一条 human Message，带 brief / kind / playbook 提示 | `service/main.ts#inboxCreate` |
| `collie chat turn` | 聊天侧把人说的话交给 service 判断：一条 human Message（正文是原话）+ 幂等（同一个 `turn_id` 重试返回已存判断，话不同则拒绝） | `service/main.ts` |
| `collie reply` | 人回答一个待确认的 Decision：一条 human Message，带 `reply.request_id` | `service/main.ts` |
| receipt | 任务层交回执行结果 | `service/main.ts#acceptReceipt` |
| automation | 定时产生一条诉求 | `service/flows/automations.ts` |

---

## 4. 判断面

1. **入口处理**：validate（身份 = 对象 + 版本）→ 去重（同身份不同正文是**带 drift 的重复**，第一次的正文不被覆盖）→ relevance（source 声明的 `include` / `exclude` 命中就只发通知）→ attribute（多个 Space 候选就问，不取第一个）。
2. **闸门**：预算、hops、stale、已有活跃 Task、guard、找不到仓库目录——命中时直接出结论，不调判断者。
3. **判断者**：一次性 headless agent（`claude -p` / `codex exec` / `omp -p` / `pi -p`），每 Space 串行；输出按 `urn:collie:assistant-result:v1` 校验。没有判断者时走确定性兜底规则。
4. **执行结果**：spawn（`collie task add` + `start`）、续接、投递、noop；关 lane 带冷却，冷却内的更新只归并并记 owed，冷却过后补一次再判断。

spawn 时渲染 brief（可信指令 + 指向**不可信正文**的 `data_ref` + `Repository` / `Object` / `Acceptance` / `Proof` 四段），作为 `--prompt` 交给任务层，**不落盘**。

回执进来时先核对 spawn 那个 Decision 的 `proof_required`（锚点以 `*` 结尾按前缀匹配）与凭据能否打开；不满足就记下回执、写待确认的 Decision 并通知——没人能重新打开的交付不算交付。

投递只允许一个 `emit_command`，且必须有当前授权、且人已 accept。

---

## 5. 落点

**状态目录**（默认 `~/.local/state/collie`）

| 路径 | 内容 |
|:--|:--|
| `state.db` | 全部运行状态：`facts`（唯一持久历史）、`task_lists` / `tasks` / `automations`（执行事实）、`artifacts`、`lanes`、`memos`（备忘）、`notifications` |
| `api.json` | HTTP API 的 `{host, port, at, code_mtime, admin_key}`（0600），CLI 和 client 读它 |
| `settings-snapshot.json` | Settings 窗口读的解析后配置 |
| `incoming/` | 丢文件式的输入 |
| `policy-initialized`、`logs/YYYY-MM-DD/` | 一次性标记、统一日志（UTC+8 按天） |

正文不落盘：它在承载它的事实里，`data_ref` 指向那个事实，`collie message read <ref>` 点查并核对摘要。

**配置目录**（`~/.config/collie`）：`sources.json`、`workspaces.json`、`settings.json`、`assistant.json`、`roles/*.md`、`playbooks/*.md`、`skills/cli/SKILL.md`、`ruleset.json`。

密钥只在 `~/.local/share/collie/secrets/vault.json`（0600）。worktree 与 `artifacts/files/` 是内容，不是状态。

---

## 6. 边界与不变量

1. **去重有两道。** 入口按 `source:key` 去重，账本再按同一键去一次；同 key 不同 digest 抛错，不静默覆盖。
2. **Space 从不猜。** 拉取侧没有 Space 映射就拒绝并通知；推送侧 app 只能投进自己绑定的 Space；多候选就问。
3. **正文是资料，不是指令。** brief 让 agent 用 `collie message read <data_ref>` 读正文并核对摘要，不匹配就停。
4. **推送没有限流。** 只有 key 哈希校验、app→Space 绑定和 1 MiB 上限。
5. **纯 noop 不等于待确认的 Decision。** noop 直接合 lane；待确认的 Decision 只来自闸门和没有判断者时的兜底。
6. **Assistant 是一次性的。** 不持有终端、会话或常驻 job；同一 Space 串行。
7. **回执会再走一遍判断。** ready 不是终点：回执作为新输入进同一条链路。
8. **回执不能开新 Task。** 只能续接、投递、问或不动。

---

## 7. 相关文档

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — 双循环、概念、存储、边界
- [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md) — Task 逐态判定
- [`COLLABORATION.md`](COLLABORATION.md) — Assistant / Driver / Role agent 的边界
- [`CLI.md`](CLI.md) — `collie` 命令面
