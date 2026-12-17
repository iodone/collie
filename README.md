# collie

> **herdr 的双循环插件：输入进，判断，行动出。**
> 概念以 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §2 为准。

```text
输入（Message；source = 谁说的：外部系统 / 人 / 任务层）
  → 判断（Coordinator）
    → Decision：spawn_task / ask / egress / noop
      → Task（内循环）→ Receipt → 回到输入
```

装法、升级、自检与 [shepherdr](https://github.com/eliasstravik/shepherdr) 一致：`./install.sh` → `bin/collie service check`。

## 状态

- **输入**：一条 Message，两个属性——`source`（谁说的，决定要不要去重、归并、计 hops）和 `about`（新诉求还是回执，决定能不能开 Task）。正文是资料，只按引用取。
- **判断**：一个 space 一个 Coordinator，输出不可变的 Decision；动作最多一个 `spawn_task`。没有判断者时走确定性的兜底规则，不是另一条管道。
- **执行**：Task 是唯一执行状态机 `todo / running / ready / done`；driver 只通过 `ready` 交 `summary` / `details` / `proof`。
- **回执**：Receipt 回到判断面，只能续接、投递、问或不动，**不能开新 Task**。
- **Inbox**：读时投影，只有两样——Task 的状态，和待确认的 Decision。
- **存储**：一个 SQLite 数据库（`~/.local/state/collie/state.db`）持有全部运行状态；正文在承载它的事实里，配置仍是文件。

公开 `collie task` 子命令十二个：`add / list / show / edit / start / status / ready / accept / done / rm / config / switch`。

## 为什么

现在的做法是「外部事件 → 把一段提示词注入 agent 的对话」，由此有四个病：

1. **打断**——机器事件被当成了用户发言；
2. **语义混淆**——`ack`（读过了）被当成 `settle`（处理过了），队列永远清不空；
3. **无全局**——同一件事被派两次；
4. **判断散落**——有的在规则里，有的在提示词里，有的在人脑里。

## 怎么做

- **一个判断者**：每 space 一个 Coordinator；外部事件、人的话、任务层的回执都进同一个判断面，没有第二个 dispatcher。
- **入口不是概念**：poll、intake、`collie ticket create`、`collie decision commit`、`collie reply`、receipt、automation 只是「谁在什么时候产生一条 Message」，它们不判断业务。
- **一个队列**：Inbox 只由 Task 的状态和待确认的 Decision 组成；Todo / Working 是执行投影，不是队列。判断等待、失败和 noop 不产生条目。
- **一个正式出口**：需要人时是一条待确认的 Decision，渲染成无状态的 Card；worker 的权限 / 问题 hook 是另一类终端交互，不伪造 Decision。
- **交付与证据分离**：Receipt 记录每次 ready 的 summary、details 和 proof 引用；Proof 通过 viewer 展示，不扫描日志、不按发布时间推断。
- **执行与交付分离**：playbook 决定 review / verify 与 merge / comment / close 等投递；它们不是 Task 状态，也不是 accept 的前置条件。
- **政策由人定**：Coordinator 只能起草规则，不能自改。

## 结构

```mermaid
flowchart TB
  H["人"] <--> I["Inbox<br/>Task 状态 + 待确认的 Decision"]
  subgraph OUTER["外循环 · 判断与注意力"]
    CO["Coordinator<br/>唯一判断者"]
    D["Decision<br/>spawn / ask / egress / noop"]
    L[("facts<br/>输入 · 判断 · 回执 · 投递")]
    CO --> D
    CO <--> L
  end
  subgraph INNER["内循环 · 执行"]
    T["Task<br/>driver + role agent"]
    R["Receipt<br/>summary / details / proof"]
    T --> R
  end
  I -->|"输入"| CO
  CO -->|"Task / 待确认的 Decision"| I
  D -->|"spawn_task"| T
  R -->|"回执"| CO
  T -. "Task 状态" .-> I
```

## 扩展方式

扩展点是配置，不是新建目录：

- Role：`~/.config/collie/roles/*.md`
- Playbook：`~/.config/collie/playbooks/*.md`
- Source adapter：仍是代码（`service/providers/`），不能只加目录。

Role / Playbook 用 skill 风格的 `name` / `description` / `version`；详细规则见 [`docs/SETTINGS.md`](docs/SETTINGS.md)。

## 文档

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 双循环、概念、闸门、存储、边界（词汇真源）
- [`docs/MESSAGE-FLOW.md`](docs/MESSAGE-FLOW.md) — 一条输入从入口到人看见结果
- [`docs/COLLABORATION.md`](docs/COLLABORATION.md) — Coordinator / Driver / Role agent 的边界
- [`docs/TASK-LIFECYCLE.md`](docs/TASK-LIFECYCLE.md) — Task 逐态判定
- [`docs/CLI.md`](docs/CLI.md) — `collie` 命令面
- [`docs/RUNBOOK.md`](docs/RUNBOOK.md) — 安装、排障、回滚
- [`protocol/README.md`](protocol/README.md) — schema 索引

## 依赖

herdr-app（含 herdr-core）、bun、git、至少一个已登录的 CLI agent；使用 GitHub / GitLab 投递时还需要已登录的 `gh` / `glab`。执行层与 artifacts 都由 service 自己回答（`collie task` / `collie artifact`）；运行期与测试都不需要 Python。

入口去重与归并的机制参照 [agent-autoloop](https://github.com/KKKKhazix/agent-autoloop)：来源自己连进来、`source + key` 去重、同对象归并、hops 熔断。
