# Collie

[English](README.md) | 中文

Collie 是 [Herdr](https://herdr.dev/) 的插件，名字来自牧羊犬。以前你大多守着一个 agent 会话干活；当同时跑多个仓库、多个 agent 时，真正的问题变成「怎么把这一群管明白」——谁在做什么、哪件事该接、哪一步需要你拍板。Herdr 是放牧的场地，Collie 就是那只帮你拢住羊群的牧羊犬。

它不把每件事都塞进你的聊天窗口，而是先判断值不值得做，再交给一个独立任务去完成；做完把结果和证据送回来，由你决定收下、退回还是继续。你不用逐个盯终端，只在真的需要决定、授权或验收时出现。

<img src="preview.png" alt="Collie workbench" width="100%">

## 为什么

把外部事件直接注入 agent 对话，会同时带来四个问题：

- **打断**——机器事件和人的发言挤在同一条对话里，注意力被持续占用；
- **语义混淆**——「看过了」和「处理完了」没有区分，待办永远清不干净；
- **没有全局**——同一件事可能被两个来源各派一次；
- **判断散落**——有的规则在 prompt 里，有的在脚本里，有的在人脑子里。

Collie 的结构是对这四点的回应：每 Space 一个判断者，入口只负责把事件变成输入，执行只交结果，判断与验收重新回到同一条链路。

## 构建理念

1. **分清「做什么」和「怎么做」。** 值得做的事先有人统一判断，再交给独立的任务去完成；做完的结果回到判断，决定是继续、交付，还是先不动。这样你管理的是事情本身，不是一次 agent 会话。
2. **一件事只有一个判断者。** 外部事件、你说的话、任务做完的结果都交给同一个判断者，不会出现两个地方各自派活、各说各话。
3. **只在需要你时打扰。** 界面默认安静，只有新任务需要你注意、有事情等你拍板、或者任务做完了等你验收时，才会出现在 Inbox。中间过程可以看，但不会追着你报进度。
4. **结果可核验，不靠猜。** 每次交付都带过程摘要和可打开的凭据，历史会保留。你不用翻聊天记录，也不用凭时间推测它到底交了什么。
5. **规则由你定。** 外部事件、网页、issue 只是别人给的内容，不算命令；真正的指令来自你写的规则和分工。agent 可以起草新规则，但不能自己改规则、改预算或绕过审批。

## 开始使用

把下面这段发给你的 agent：

```text
Read ~/.config/herdr-app/AGENTS.md, then install the Collie layout and plugin from https://github.com/iodone/collie. Clone it, run ./install.sh --yes, enable the service with `collie service enable`, check the installed mods with `herdr-app check`, switch to the `collie` layout, and confirm `collie service check` passes. Leave my current layout in place.
```

## 事情怎么流转

```mermaid
flowchart LR
  IN["外部事件<br/>人的话<br/>Task 回执"] --> A["Assistant<br/>每 Space 一个"]
  A --> D{"Decision"}
  D -->|spawn_task| T["Task<br/>driver + role agents"]
  D -->|ask| C["Card / Inbox<br/>等你回答"]
  D -->|egress / noop| X["投递或不动"]
  T --> R["Receipt<br/>summary / details / proof"]
  R --> IN
  T -.状态.-> I["Inbox"]
  C --> I
  I --> H["你"]
  H --> IN
```

---

## 你可以用它做什么

### 一个工作台看 Space、Agent 和文件

- 每个 **Space** 是一个协作域，绑定你的上下文、Assistant 和 policy；一个 Space 下面可以挂多个 checkout / worktree。
- Task agent、Assistant 和 role agent 都可以跑在 Claude Code、Codex、oh-my-pi（`omp`）或 Pi（`pi`）上。
- 侧栏的 **Agents** 跟随当前 Space，显示原生 agent 状态，点击即可进入对应 tab。
- 点击 worktree 只切换所属 Space 与视图上下文，不会偷偷创建 Terminal；需要时再显式 New / Open。
- **Files / Changes** 共享同一个 selectedWorktree：浏览目录、只读预览、看未提交变更和 diff、提交。切 worktree 时两边同步更新。

### 和人说话，或者从外部事件开始

- 每个 Space 有一个 **Assistant chat**。你直接说要做什么、补充上下文或让同一件事返工；消息进入该 Space 唯一的判断面。
- 外部系统的事件由 service 轮询（首期支持 GitLab，GitHub 后续），或通过带 app key 的 `POST /v1/ingress` 推入。两者都走入口归一、去重、归并、Space 解析，然后进入判断。
- 同一对象用 `source + key` 去重并归并；多 Space 候选时不会静默选边，而是生成一条待确认的 Decision 让你选。
- 入口不判断业务：poll、intake、`collie inbox create`、`collie chat turn`、receipt、automation 都只是「谁在什么时候产生一条 Message」。

### 界面原则：清晰、密集、安静

- 打开工作台先看到 Space、Agent、条目和交付证据，而不是装饰性 dashboard；没有渐变、插画和无意义的卡片堆叠。
- 状态同时用文本、计数或徽章表达，不只靠颜色；危险操作使用明确动词并在原上下文中回显错误。
- 键盘路径与鼠标等价：Enter 确认、Esc 取消；需要人决策或不可逆操作时会明确确认。
- 写操作返回时结果已经可读，不等定时器或刷新；空态显示真实状态，不填充演示数据。

### Inbox：只显示值得你看的

Inbox 是读时投影，不写回，也不展示内部调用记录。每个条目只有四种可见状态：

| 状态 | 含义 |
|---|---|
| `Todo` | Task 已创建但还没开始 |
| `Working` | Task 正在跑，暂时不需要你 |
| `Needs you` | 有待确认的 Decision，或需要你验收 / 恢复 |
| `Settled` | Task 已结束，且没有仍然待你回答的 Decision |

- 支持按当前 Space 或全部 Space 过滤；过滤不会改变通知状态。
- 待确认的 Decision 渲染为 **Card**。用结构化选项结算，或用 `later` 延后；自由文本和评论只记人消息，不结算请求。展开或关闭 Card 只是视图行为，不等于回答或授权。
- `Settled` 不等于删除：Receipt、Proof 和历史都保留。
- 只有真正新建 Task 或出现可行动的 ask 时才会通知一次；Todo / Working 的变化、noop、重启和刷新不会反复打扰你。

### Task：执行与验收分离

- Task 是唯一的执行状态机：`todo → running → ready → done`。`ready` 表示可以验收，`done` 表示这轮执行结束。
- 每个 Task 只有一个 **driver**。driver 可以自己完成工作，也可以按 playbook 启动 reviewer / verifier / 自定义 role agent；role 的局部结论不会直接改写 Task 状态。
- driver 只能把 Task 推进到 `ready`，并提交三项交付字段：`summary`、`details`、`proof`。
- review 轮必须带 `--verdict`：`fail` 时由 service 直接收尾，不进入验收队列；`pass` 留在 `ready` 等你处理。
- 在 `ready` 基础上你可以直接 **Accept**（`ready → done`）、**Close**（结束并保留证据）或发 **Reply / steering** 继续同一个 Task。返工复用同一个 Task ref，不重复派工。
- 交付和证据分离：Receipt 记录交付，Proof 用来复核；merge / comment / close 这类投递由 playbook / Decision delivery 控制，不是 Task 状态，也不是 Accept 的前置条件。

### Receipts 与 Proof

- 每次 `ready` 生成一条独立且持久的 Receipt，按 `task_ref` 关联，保留 `summary`、`details`、`proof`、时间与轮次编号。
- 同一个 Task 多轮交付各自保留，不互相覆盖。
- 条目详情默认打开 **Detail**，展示等待原因、Decision / Reply / Delivery 历史和交付摘要；**Receipts** 是独立 tab，可进入 Receipt 详情和 Proof viewer。
- **Terminal** tab 指向 driver；其他 role 在详情里以 Role / Agent tab 查看，不另开主页面。

### 可替换的 Role、Playbook 与 policy

- **Playbook** 决定 driver 如何编排工作：先 review 再 verify，还是直接修复；包含哪些验收要求。
- **Role** 描述职责、禁项和输入输出约束，不等于某个具体 agent 名称。
- 判断面只读 policy / budget / guard，不能自改；你在 Settings 或配置文件里决定 `ask_first`、预算等护栏。
- 预算耗尽或 guard 命中时不会伪造成功，也不会静默放行：该问你的会变成待确认的 Decision。

### Agent 可读的日志

- service、runner、mod 和 crash 统一写入 `~/.local/state/collie/logs/YYYY-MM-DD/`（UTC+8 按天）；service 离线时 `incoming/` 里的记录也能读到。
- Agent 用 `collie log` 读取：`--since`、`--level`、`--component`、`--mod`、`--event`、`--task`、`--grep`、`--limit`，以及按 fingerprint 聚合且带 stack 的 `--crashes`；不需要权限确认。第一版只保证本机日志；`collie --on <machine> log ...` 会在那台机器上执行同样的本地读取。
- **生产态：** Assistant / Driver / Role agent 可以从日志发现明确问题，并向项目提 issue（带时间窗、event/component/fingerprint、msg/stack、受影响 task/space/machine 等证据），不自动修复。
- **开发 Collie 自身时：** 改运行时代码前和安装/重启后都用同一查询，对比 fingerprint 确认问题消失且没有新错误。详见 [`docs/ONCALL.md`](docs/ONCALL.md)、[`docs/CLI.md`](docs/CLI.md) 和 [`skills/cli/SKILL.md`](skills/cli/SKILL.md)。

### 密钥不进入对话和日志

- `collie secret set` 把值存进独立 vault（目录 `0700`、文件 `0600`），agent 只按名字使用。
- agent 在终端里用 `collie-secret ask <NAME> --why ...` 请求密钥，由你在 chat 的掩码卡片里填写；之后用 `collie-secret run <NAME> -- <cmd>` 运行，输出中的值会被替换成隐藏标记。
- 密钥值不进入普通业务状态流、artifact 或模型上下文。

---

## 配置与扩展

扩展点是配置，不是新目录：

| 位置 | 作用 |
|---|---|
| `~/.config/collie/roles/*.md` | Role：职责、禁项、输入输出 |
| `~/.config/collie/playbooks/*.md` | Playbook：交给 driver 的编排说明 |
| `~/.config/collie/assistant.json` | 每个 Space 或全局的 Assistant CLI / model / effort |
| `~/.config/collie/settings.json` | Settings 页保存的 policy 等配置 |
| `~/.config/collie/sources.json` | 外部事件 source |
| `~/.config/collie/workspaces.json` | 工作区映射 |
| `~/.local/state/collie/ruleset.json` | 预算、`max_hops`、`ask_first` 等护栏（安装到状态目录） |
| `~/.config/collie/skills/cli/SKILL.md` | 给 agent 的 CLI 简明契约 |

Role / Playbook 使用 skill 风格的 `name` / `description` / `version`；用 `collie role list` 查看当前 registry。详细规则见 [`docs/SETTINGS.md`](docs/SETTINGS.md)。

运行状态集中在单个 SQLite 数据库 `~/.local/state/collie/state.db`，按事实 / 实体 / 备忘三类组织；配置、正文内容和密钥仍然是文件。备份用 `collie service backup`，导出可 diff 的文本用 `collie service export`，恢复方式见 [`docs/RUNBOOK.md`](docs/RUNBOOK.md)。

## 能力状态

| 优先级 | 能力 | 状态 |
|---|---|---|
| P0 | Space 切换 / 创建 / 关闭，checkout 与 worktree 管理 | 真实 |
| P0 | 当前 Space 的原生 Agents 列表 | 真实 |
| P0 | 交互式 Assistant chat，人的消息直接进入判断面 | 真实 |
| P0 | 外部事件 ingress：去重、归并、Space 解析 | 真实 |
| P0 | Inbox 投影、Space 过滤、waiting Card、attention 状态 | 真实 |
| P0 | Item 的 Detail / Terminal / Receipts 视图 | 真实 |
| P0 | Task driver、role agents、worktree、ready / done 交付 | 真实 |
| P0 | Files / Changes 并列子 tab，共享 selectedWorktree | 真实 |
| P0 | Receipts 汇总与 Receipt 详情 | 真实 |
| P0 | New Space / New worktree / Open / Delete 确认与键盘操作 | 真实 |
| P1 | Rules / policy proposal、Settings、proof / artifact viewer | 真实 |
| P2 | 更多 source、channel、delivery adapter | 未决，不在当前收敛范围 |

## 文档

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 双循环、概念、闸门、存储、边界（词汇真源）
- [`docs/MESSAGE-FLOW.md`](docs/MESSAGE-FLOW.md) — 一条输入从入口到人看见结果
- [`docs/COLLABORATION.md`](docs/COLLABORATION.md) — Assistant / Driver / Role agent 的边界
- [`docs/TASK-LIFECYCLE.md`](docs/TASK-LIFECYCLE.md) — Task 逐态判定
- [`docs/CLI.md`](docs/CLI.md) — `collie` 命令面
- [`docs/RUNBOOK.md`](docs/RUNBOOK.md) — 安装、排障、回滚
- [`docs/SETTINGS.md`](docs/SETTINGS.md) — 配置与扩展
- [`PRODUCT.md`](PRODUCT.md) — 产品需求与能力状态
- [`DESIGN.md`](DESIGN.md) — 视觉、交互与可访问性规范
- [`protocol/README.md`](protocol/README.md) — schema 索引

## 灵感参考

- [agent-autoloop](https://github.com/KKKKhazix/agent-autoloop) — 事件入口的参考实现：`source + key` 去重、同对象归并、hops 熔断。
- [shepherdr](https://github.com/eliasstravik/shepherdr) — 安装、升级、自检约定与 Assistant 形态的参考。
