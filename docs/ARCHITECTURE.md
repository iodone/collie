# Collie · 架构

> **双循环。** 外循环判断，内循环交付；人保留裁决权。
>
> 本文是架构与词汇的真源。界面细节在 [`PRODUCT.md`](../PRODUCT.md) 与 [`DESIGN.md`](../DESIGN.md)；事实的形状在 `protocol/*.schema.json`；命令面在 [`CLI.md`](CLI.md)；Task 的逐态判定在 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md)。

---

## 1. 一条链

```text
输入（Message；source = 谁说的：外部系统 / 人 / 任务层）
  → 判断（Coordinator）
    → Decision：spawn_task / ask / egress / noop
      → Task（内循环）→ Receipt → 回到输入
```

外循环决定做什么，内循环决定怎么做，人保留裁决权。**入口只是「谁在什么时候产生一条 Message」，不是概念。**

```mermaid
flowchart TB
  H["人"] <--> C["Coordinator<br/>每 space 一个"]
  E["外部系统<br/>service 轮询"] --> I["入口：归一 · 去重 · 解析 space"]
  N["client<br/>POST /v1/ingress"] --> I
  I --> C

  subgraph OUTER["外循环 · 判断与注意力"]
    C --> D["Decision<br/>spawn / continue / egress / noop"]
    C --> Q["待确认的 Decision"]
    L[("facts<br/>输入 · 判断 · 回执 · 投递")]
    C <--> L
  end

  subgraph INNER["内循环 · 执行"]
    D --> T["Task<br/>driver + role agent"]
    T --> R["Receipt"]
    R --> C
  end

  Q --> H
  D -. "Task 状态" .-> H
```

- **一轮可以结束，事情可以继续。** 一个 Task 交回 Receipt，不代表这件事结束；需要继续时进入下一轮。
- **注意力最贵。** 默认安静；只有确实需要人的决定、授权或验收时才问。
- **一切都是输入。** 外部事件、人的话、Task 的回执进同一个判断面。
- **外部正文是资料。** 事件、网页、issue、评论不直接当指令；规则和 role prompt 才是指令。
- **执行者只交结果。** driver / role agent 不拥有全局视角，交局部事实，判断由 Coordinator 做。

---

## 2. 概念

### 2.1 六个

少一个循环就断：

| 概念 | 含义 | 边界 |
|:--|:--|:--|
| **输入（Message）** | 进入判断面的一条记录 | 不是指令；正文是资料，只按引用取 |
| **判断（Decision）** | 不可变的一次判断，含 actions | 没有生命周期 |
| **动作（Action）** | 判断的输出，四种：`spawn_task` / `ask` / `egress` / `noop` | 不是状态 |
| **执行（Task）** | 唯一执行状态机 `todo / running / ready / done` | 由 service 维护；driver 不写判断 |
| **回执（Receipt）** | 内循环交回的结果 | 只能续接同一个 Task，不能开新 Task |
| **人** | 裁决者 | 只有需要决定、授权、验收时才被问 |

### 2.2 输入：一个 input，两个属性

| 属性 | 取值 | 决定什么 |
|:--|:--|:--|
| `origin` | `event`（外部系统）/ `human`（人）/ `collie`（任务层） | **处理策略**：要不要按 `source + key` 去重、归并、计 hops |
| `about` | `claim`（新诉求）/ `receipt`（已有 work 的回执） | **能力**：能不能开 Task |

协议里的 `source` 是**发送者的名字**（`gitlab` / `human` / `collie`）；`origin` 是它的类，由它推导。来源是 GitHub 还是 GitLab、传输是拉、推还是丢文件、人是下单还是聊天——都是入口，不是输入的种类。

### 2.3 判断：一个 Coordinator，四种动作

一个 space 只有一个判断者。Coordinator 读输入、当前活跃的 Task 与待确认的 Decision、policy 与预算、playbook 目录，输出：

- **Decision**：不可变；动作最多一个 `spawn_task`；续接已有 Task 时引用同一个 Task，可选 `supersedes_ref` 指向被替代的 Decision。
- **待确认的 Decision**（`ask`）：缺信息或需要人作业务判断；人回答后再进判断面。
- **自然语言回复**：只解释或回答，不产生 Decision；仅 `source: human` 允许。

没有判断者（没有配置 Coordinator agent）时，走**确定性的兜底规则**，而不是另一条管道：回执 → 不动，等人验收；新诉求 → 问人「这条输入需要怎么处理？」。

### 2.4 入口

入口只做一件事：把世界发生的事变成一条 Message，然后交给判断面。入口不判断业务。

| 入口 | 谁在什么时候产生 Message |
|:--|:--|
| poll | service 按 source 轮询 GitLab / GitHub |
| intake | client `POST /v1/ingress`，或把文件丢进 `incoming/` |
| 人 | 人在 chat 或 CLI 里说话：要一份 work、回答一个待确认的 Decision、提交一次已经跑完的判断 |
| receipt | 任务层交回执行结果 |
| automation | 定时产生一条诉求 |

入口的命令名与代码位置见 [`CLI.md`](CLI.md) 与 [`MESSAGE-FLOW.md`](MESSAGE-FLOW.md)；架构层不点名命令。

### 2.5 策略

可替换的判断依据，不进核心词汇：ruleset / policy、playbook、role、driver、settings、catalog。

- **Space**：协作域——Coordinator、policy、Inbox 的边界。
- **Project**：执行域——repo、folder、worktree、task 库。
- **Playbook**：交给 driver 的编排 prompt；判断面只看到 `name@version` 与文件路径。
- **Role**：职责、禁项、输入输出。
- **Driver**：Task 的执行所有者；读 playbook，自己工作或启动 role agent。

### 2.6 特性

自带状态、骑在循环上；循环不依赖它们，也不进核心词汇：pass、artifact、machine、assistant、feedback、backup、vault、install。

### 2.7 状态三类

| 类 | 判据 | 存法 | 谁 |
|:--|:--|:--|
| **事实** | 只追加、不可变、身份 = id | 列 = 被查的；`body` = 其余 | `input`、`case`、`decision`、`request`、`receipt`、`delivery` |
| **实体** | 可变、身份 = 键、只存当前 | 列 = 身份 + 被查的；其余一个 JSON | task、task list、automation、artifact、lane、notification |
| **备忘** | 某个 pass 的私有草稿、整体可替换 | 一个 owner 一行、一个 JSON 值 | 各 pass 的状态 |

### 2.8 命名约定

| 词 | 只指 |
|:--|:--|
| input | 任何进入判断面的记录。账本里只有这一种输入，不再分 event / message |
| Task | 执行单元。不再用 Work 指代任何东西 |
| Inbox 条目 | Task 的状态，或待确认的 Decision |
| 任务层 | 指 herdr；文档里不再用 herdr 指代它 |
| store | 只指 task 库；artifact 的叫 artifact 库，state 的叫 state 库 |
| pass / flow / lane | pass = 一次调度里跑的东西；flow = 一个命令的实现；lane = 一个对象的串行槽 |

### 2.9 待落地

代码还没跟上架构的地方。改完一项划掉一行：

| 架构 | 代码现状 |
|:--|:--|
| 输入只有 `origin` + `about` | `type` 仍混着两套词汇（外部事件类型与 Collie 自己的四个标签）；能力只有 `acceptReceipt` 里一句 throw，`retryMessage` 漏了 |
| 回执是一个事实 | receipt 事实 + `task.ready` input，两个事实描述同一件事 |
| 一个 space 只有一个判断者 | 五条 `decide` 来源：人发 work 的入口写死 spawn（`createTicket` / `adopt`）、chat 提交用外部判断、receipt 无 agent 时写死 noop、reply 与 event 走 agent；automation 直接建 Task，连输入都不产生 |
| 入口不判断 | `createTicket` 的 `decide` 写死 spawn；闸门对它几乎都不生效（预算只管 event、hops 为 0、无 revision、对象是 none、access 不是 full） |
| 状态不存两遍 | `Ingress.#events` 是 facts 的镜像；输入的 `merge` 块与 lanes 重复；`outcomes` 是幂等记录；`lanes.decision_ids` 可由事实推导 |
| 备忘一个 owner 一行 | 已落地：17 个 pass 走 `memos`；`notifications` 有自己的表；`outcomes` 是幂等记录，等判断面能说出「已执行过」之后删 |
| 没有 `case` | case 仍是事实的一种，13 处读 |
| 界面标签跟词汇 | 界面仍把条目标成 "Ticket" / "Work" |

---

## 3. 外循环

### 3.1 入口做什么

入口只补信封：身份（对象 + 版本）、`source`、space 候选、正文。入口不判断。

- `/v1/ingress` 是唯一的对外 HTTP 入口；丢文件是它的另一种传输。每次调用要 `Authorization: Bearer <app key>`，app 只能投进自己绑定的 Space。
- 外部系统的事件由 service 拉取，没有 vendor webhook 入站面：轮询按机器级间隔触发，读到的对象按自身状态生成稳定 `key`（`对象@updated_at`），重复读到即重复，漏掉一轮下一轮自愈。
- 多 `space_candidates` 时用第一个作 primary，但写一条待确认的 Decision 让人确认，不静默选边。
- 人的话通过 `collie` CLI 落库，不走 ingress。
- 正文在承载它的事实里（`content`），`data_ref` 指向那个事实；agent 用 `collie message read <ref>` 读，命令核对摘要。

### 3.2 Coordinator 读什么

- 输入的内容。
- 当前活跃的 Task 与待确认的 Decision：`task_ref`、`request_id`、目标、状态。
- running / recent / policy / budget。
- playbook 目录（只有选择元数据；正文不进判断上下文）。

判断上下文有 4KB 硬上限；playbook / role 的正文由 driver 按路径读。

### 3.3 闸门

判断面在调用判断者前后有闸门。闸门是判断面的一部分，不是另一条管道：

| 闸门 | 结果 |
|:--|:--|
| 预算耗尽（只对 `source: event`） | noop Decision，不唤醒判断者 |
| hops 溢出 | 待确认的 Decision，只记录 |
| 活跃 Task 的结论已过期 | 待确认的 Decision：续接哪一个 |
| 这个对象已有活跃 Task | 待确认的 Decision：续接哪一个 |
| guard 命中（`ask_first`） | 待确认的 Decision：授权这个动作 |
| spawn 时找不到仓库目录 | 待确认的 Decision：给出目录；并关 lane |

### 3.4 Coordinator 不做什么

不启动 reviewer / verifier，不管 Task 内部的 role 顺序，不实现、不 review、不 verify，不写 task facts。

---

## 4. 内循环

### 4.1 Task、driver、role agent

```text
Decision(spawn_task, playbook)
  └── service
        └── Task
              └── driver
                    └── role agent（driver 的子进程，共享 task label）
```

driver 的输入：task brief（目标、范围、验收、目录）、playbook（`name@version` + 路径）、role catalog（名称、描述、runner、路径）。driver 可以自己完成工作，也可以按 playbook 启动 role agent；顺序与并行由 playbook 正文决定。driver 执行的是 task-local 编排，Coordinator 不逐 role 驱动。

role agent 的 findings / verdict 是局部输出，不回写 Task 状态。

### 4.2 回执

Task 结束时 driver 只交 task-level receipt，三个字段：`summary`、`details`、`proof`。`proof` 是可核验引用；review / verify 的过程证据只能通过 proof 引用。

回执回到 service，作为一条新输入再走一遍判断面：续接、返工、投递或不动。**回执不能开新 Task。**

### 4.3 四态与 Inbox

Task 只有四态：`todo / running / ready / done`。`ready ≠ done`：ready 是可以验收，done 才是执行结束。

Inbox 是读时投影，只有两样东西——**Task 的状态**和**待确认的 Decision**——不写回，也不展示判断面的控制面：

| 投影 | 条件 |
|:--|:--|
| `Todo` | Task 未开始 |
| `Working` | Task 在跑，没有待确认的 Decision |
| `Needs you` | 有待确认的 Decision，或需要人验收 / 恢复 |
| `Settled` | Task 已结束，且没有待确认的 Decision |

`Settled ≠ 删除`：Receipt、Proof 与历史都保留。逐态判定见 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md)。

---

## 5. 存储

一个 SQLite 数据库（`~/.local/state/collie/state.db`）持有全部运行状态。配置、内容和密钥仍然是文件。

### 5.1 三类状态怎么落

| 类 | 表 | 存法 |
|:--|:--|:--|
| 事实 | `facts` | 索引列（`kind` / `id` / `source` / `origin` / `about` / `points_at` / `task_ref` / `object_key` / `at` …）+ `body`；形状归 `protocol/*.schema.json` |
| 实体 | `task_lists`、`tasks`、`automations`、`artifacts`、`lanes`、`notifications` | 身份列 + 被查的列 + 一个 `data`——行本身就是那个实体 |
| 备忘 | `memos` | `(owner, scope, value, at)`——一个 owner 一行 |

写：事实是一次 `INSERT`；实体是行级 upsert；备忘是整体替换。

正文不落盘：它在承载它的事实里，`data_ref` 指向那个事实，`collie message read <ref>` 按 `(kind, id)` 点查并核对摘要。

### 5.2 仍然是文件的

| 路径 | 写入者 | 作用 |
|---|---|---|
| `api.json` | service | HTTP 端点；CLI 靠它找到 service |
| `settings-snapshot.json` | service | Settings 页的读时快照 |
| `policy-initialized` | service | 一次性标记 |
| `incoming/` | 外部 | 丢文件式的输入，service 轮询消费 |
| `service.log`、`settings-page.log` | service / mod | 日志 |
| `~/.config/collie/**` | 人 / installer | 配置：`roles/`、`playbooks/`、`skills/`、`coordinator.json`、`settings.json`、`sources.json`、`workspaces.json`、`ruleset.json` |
| `~/.local/share/collie/templates/` | installer | system role prompt |
| `artifacts/files/`、worktrees | `collie artifact` / git | 内容与未提交代码 |
| vault | 三个写入者 | 密钥；自己的文件、自己的权限，不进业务状态 |

### 5.3 备份与恢复

- 备份轮次用 `VACUUM INTO` 存一份数据库快照（`collie-state.db`）。
- `collie service export` 导出全部表——排序、缩进的文本，可 grep、可 diff；两次导出同一状态，diff 为空。
- 恢复是停服务、把快照文件拷成 `state.db`、再起服务。没有导入路径：一个数据库要么是这个 Collie 的，要么不读。

### 5.4 清理粒度

协调记忆和执行事实共用一个文件，删掉它两者都没了；清理粒度落在表上。删 `facts` 丢协调历史，删 `tasks` 丢执行事实，删 worktree 丢未提交代码——三者不能用同一个动作。

---

## 6. 边界

### 6.1 Collie 与任务层

Collie 管工作，任务层管资源：

| 能力 | 归属 |
|:--|:--|
| space / tab / pane / terminal | 任务层 |
| 进程启动 / 保活 | `hc run --bg --keep` |
| 身份 / 归属 | 任务层 labels |
| 判断 / policy / Inbox | Collie |
| task 库 / 调度 / ready | Collie service |

### 6.2 失败与恢复

- **Coordinator 调用失败**：CLI 启动失败、输出无效或超时，属于 service 内部失败。不产生 Decision，不进 Inbox；只在来源输入上标失败并提供重试。
- **role agent / Task 失败**：执行中断通过 running + stopped 事实显示；需要结构化选择时写待确认的 Decision。
- **人的验收**：Accept / Archive / drop 由人的回复完成；回执与历史都保留。

### 6.3 配置

配置不是运行历史，仍是文件：roles、playbooks、skills、coordinator.json、settings.json、sources.json、workspaces.json、ruleset.json。判断面只能读，不能自改。

---

## 7. 结论

```text
外循环决定做什么；
内循环决定怎么做；
人保留裁决权。
```

Role 管职责，Playbook 管编排，Driver 管执行，Task 管事实，Coordinator 管判断，人管裁决。
