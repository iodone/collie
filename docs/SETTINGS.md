# Collie · Settings

> 配置分两层：**System** 是 Collie 自带的系统定义；**User** 是 `~/.config/collie/` 下的用户级配置。Settings 直接展示和编辑 User 层。

---

## 1. 顶层结构

```text
协作模式 | 连接 | 工作区 | 系统
```

「协作模式」的左侧栏：

```text
System
  Coordinator
  Driver
────
User
  Roles
  Playbooks
```

- `System` 下的 Coordinator / Driver 是固定系统角色，定义不可覆盖；页面只调整它们的 runner 配置。
- `User` 下的 Roles / Playbooks 全部来自 `~/.config/collie/`，可编辑、可新建。
- 「工作区」三组：`Task`、`Notify`（都按 Space 分层）和 `Machines`（机器层，不随空间）；定义文件本身没有 Builtin / User / Project 三层目录。

---

## 2. 配置路径

```text
System roles
  ~/.local/share/collie/templates/coordinator.md
  ~/.local/share/collie/templates/driver.md

User config
  ~/.config/collie/roles/*.md
  ~/.config/collie/playbooks/*.md
  ~/.config/collie/skills/cli/SKILL.md
  ~/.config/collie/coordinator.json
  ~/.config/collie/settings.json
  ~/.config/collie/sources.json
  ~/.config/collie/workspaces.json
```

`settings.json` 只有一套分层 schema：

```json
{
  "everywhere": {
    "tasks": { "max_running": 3 },
    "notify": { "level": "all", "alerts": true },
    "roles": { "reviewer": { "model": "sonnet" } },
    "machine": { "start_memory": 80, "low_priority": true }
  },
  "machines": { "local": { "tasks": { "max_running": 5 }, "machine": { "start_memory": 70 } } },
  "spaces": {
    "collie": {
      "tasks": { "base": "release" },
      "notify": { "level": "needs_me" },
      "roles": { "driver": { "agent": "codex" } }
    }
  }
}
```

- 层序（由宽到窄）：`everywhere` → `machines[here]` → `spaces[spaceId]`。
- **只按 id 精确匹配，没有 folder 回落**：同一个 folder 上的两个 Space 各取各的值。
- **Project 不是一层**：它只决定 Task 在哪个 folder 里跑，不带自己的设置。`spaces[space].projects` 里的旧键不再被读取，下一次写入会把它从文件里去掉。
- Task-store 设置只有四个键，走全部三层：`max_running`（同时在跑的 Task 上限）、`base`（新 Task 从哪个分支拉出）、`start_notes`（driver 开工前要做的）、`finish_notes`（driver 报 ready 前要做的）。
- 通知设置（`notify.level`、`notify.alerts`）走同样三层。`level` 是 `all` / `needs_me` / `off`，只管 Coordinator 推给你的东西（Needs your reply）；**Task 永远推**。`alerts: false` 表示这台设备什么都不弹。
- 机器设置（`machine.*`）只有两层：`everywhere.machine` → `machines[<name>].machine`，Space 不是它的层。五个键：`start_memory`、`start_disk`（百分比）、`start_load`（核数的倍数，1 = 100%）、`low_priority`（布尔）、`worker_memory`（GB，0 关）。页面只写 `everywhere.machine`（这些行对每个 Space、每台机器都一样）；`machines[<name>].machine` 仍被 adapter 读取（手写），生效值来自那一层时页面显示 `Inherited from This machine`。
- 协作设置（`roles.<role>`）走同样三层，逐字段合并。
- Coordinator runner 写在 `coordinator.json` 的 `everywhere.coordinator` 与 `spaces[space].coordinator`。
- `base` 在**新建 Task 时**生效；运行中的 Task 保留创建时的快照。配置的分支在这里或 origin 上找不到时，Task 回落到 folder 当前分支，并在 Task 上记下 `base_missing`，不会让 spawn 失败。
- Task 永远在自己的 worktree 里跑，分支名按 `task/{n}-{slug}` 自动生成：两者都不是设置。
- 没有自动归档：Done 的 Task 留在列表里，只有人的 Archive Reply 才会终结它。
- 根层的 `driver` / `reviewer` / `verifier` profile 和 `tasks.review_rounds` 已删除：除断言其不存在的测试外，没有读取方，也没有写方；没有双读兼容层。

以下旧路径已废弃：

```text
~/.config/herdr-core/templates/roles/
~/.config/herdr-core/templates/playbooks/
<project>/.collie/roles/
<project>/.collie/playbooks/
<project>/.agents/skills/collie/
```

固定角色：

```text
coordinator / driver
```

用户不能创建或覆盖这两个 name。

---

## 3. Roles 页面

```text
Roles
  directory: ~/.config/collie/roles

  [ Select file ▾ ]  [ New ]
```

选中文件后的顶部操作栏：

```text
name.md                              Delete   Cancel   Save
Runner | Prompt
```

- 文件名使用普通文本样式，不加输入框外观；点击即可编辑，保存时改名会移动文件。
- 按钮遵循 Herdr 视觉规则：`New` / `Delete` 为 secondary，`Cancel` 为 plain，`Save` 为唯一的 primary。
- `Delete` 打开独立确认框；确认框的主按钮写动作本身（`Delete role` / `Delete playbook`），`Cancel` 为 plain。删除后重新加载 catalog。
- `Runner` 和 `Prompt` 是 tab：
  - Runner：工具、模型、思考强度，与 Coordinator / Driver 一致，写入 `~/.config/collie/settings.json`。
  - Prompt：带边框的整文件编辑器，YAML frontmatter 和 Markdown 正文一起编辑。

`New` 会立即在 `~/.config/collie/roles/` 创建一个完整模板文件并打开；不需要先填表单。

---

## 4. Playbooks 页面

```text
Playbooks
  directory: ~/.config/collie/playbooks

  [ Select file ▾ ]  [ New ]
```

页面使用同样的顶部操作栏和 `Prompt` tab：

- 文件名普通文本、Delete / Cancel / Save
- 整文件编辑器：YAML frontmatter + Markdown body

`New` 同样立即创建一个模板文件并打开编辑。

---

## 5. 工作区页面

「工作区」左列三组：`Task`、`Notify`、`Machines`。前两组页头是 `Applies to` 下拉（Everywhere，或某个 Space）；`Machines` 没有下拉，页头只有一句「The same for every space.」。

```text
Task
  Applies to  [ collie ▾ ]
  Only this space, on This computer. What it doesn't set is inherited from Everywhere.
  ~/work/system-weaver

  Tasks at once        −  5  +          Set for this space · Reset
  Base branch          [ release ]      Inherited from Everywhere
  Before you start     [ … ]            Inherited from Everywhere
  Before you say ready [ … ]            Inherited from Everywhere

Notify
  Notify               All | Needs me | Off    Inherited from Everywhere
  Alerts on this device              [ on ]    Set for this space · Reset

Machines
  The same for every space.
  When new tasks wait, on every machine
  Memory busy above        −  80%  +
  CPU busy above           − 100%  +
  Disk busy above          −  90%  +
  Workers run at low priority      [ on ]
  Memory cap per worker   −  Off   +

  This computer
  Health                                  Read just now
  CPU     89%   Load 10.6 on 12 cores
  Memory  60%   14 GB of 24 GB
  Disk    82%   home 82% · 82 GB free
```

- **Task** 四行就是四个 task-store 键：`Tasks at once`（步进，最小 1）、`Base branch`（单行）、`Before you start` 与 `Before you say ready`（多行，进 driver 的 brief）。
- **Notify** 两行：`Notify`（All / Needs me / Off，只管 Coordinator 推的 Needs your reply；Task 永远推）和 `Alerts on this device`（关掉这台设备什么都不弹）。
- **Machines** 五行：`Memory busy above`、`CPU busy above`（核数的倍数，页面按百分比显示和步进）、`Disk busy above`、`Workers run at low priority`、`Memory cap per worker`（GB，0 显示 Off）。这一组没有下拉：这些行对每个 Space、每台机器都一样，写在 `everywhere.machine`。下面的 `This computer` 只读：CPU / Memory / Disk 由 vendored `machine.py` 现场读出，不落盘。
- 每行下面只有两种说明：本层有这个键时是 `Set for this space · Reset`（Everywhere 作用域下是 `Set for Everywhere · Reset`），`Reset` 删掉本层的键；本层没有时是 `Inherited from <Default | Everywhere | This machine | This Space>`。
- 直接改值就是写本层的键；清空输入框同样是删键，字段重新继承。
- 远端机器上的 Space、另一台机器自己的机器行，以及被窗口推送过来的副本，在本页**只读**：设置文件属于那台机器，去它的窗口改。
- 角色与 Coordinator 的 runner 不在这一页：它们在「协作模式」里配置（写 `everywhere` 层）。

页面不直接读写 `settings.json` / `coordinator.json`，也不自己解析层序：

- **读**：`$HOME/.local/state/collie/settings-snapshot.json`。service 在启动、每次写入之后和每 15s tick 都会重写它，内容是每个作用域的解析结果（`workspace.everywhere`、`workspace.<spaceId>`、`machines`）、协作模式要显示的 `collaboration`（Everywhere 的 Coordinator runner 与每个角色 runner，带 provenance 和本层是否设置）、Ingress 页要显示的 `ingress`（connections / sources / clients，以及每个 source 的轮询状态 `poll`），以及上一次写入的回执 `last_write`。页面用文件 API 读它——Herdr 窗口里的 `exec` 对这个页面不返回，所以读不能依赖 `collie settings …`；页面自己不打开任何配置文件。
- **写**：页面把请求写进 `$HOME/.local/state/collie/settings-write.json`（一条或多条，按顺序），service 下一次 tick 应用它并刷新快照，页面随后重读。CLI 的 `collie settings workspace` / `collie settings machines` / `collie settings write` 仍然可用，只是不再是页面的通道。
- **所有配置写入只有 service 一个写者**：`settings.json`（task / notify / machine / role）、`coordinator.json`（Coordinator runner，CLI / effort 的校验和 model 的规整也在 service 一处）、`sources.json`（连接、source 与 client）。窗口不再直接读写这三个文件；原来的 `lib/inbox-settings.js`（路径拼装 + 按层合并）已整体删除。
- **例外**：`~/.config/collie/roles/*.md` 和 `playbooks/*.md` 是人自己定义的文件，页面直接读写，保存后调用 `collie roles reload`。

---

## 6. Frontmatter

Role 和 Playbook 使用同一套 skill 风格字段：

```yaml
---
name: reviewer
description: 只读评审一个已完成的 diff，按级别交 findings，不实现、不跑验证、不决定合并
version: 5
---
```

- `name` 是稳定标识，必须唯一，建议与文件名一致。
- `description` 只用于选择，不承载完整 prompt。
- playbook 必须有 `version`，Decision 锁定 `name + version`；role 的 `version` 可选。
- review / verify 与 merge / comment / close 等 delivery 都写在 playbook 正文中，由 driver 按流程执行；frontmatter 不定义 Task gate。
- 正文承载职责、禁项和完整 prompt。

## 7. 保存与校验

- 整个文件原样写回，不再由 Settings 重新拼 frontmatter。
- 新建时自动选择不冲突的文件名，不覆盖已有文件。
- 文件名必须留在当前目录，不能包含路径分隔符或 `..`。
- 保存后调用 `collie roles reload`，让 coordinator / driver 立刻使用新定义。
- 文件写成功但 reload 失败时，错误留在页面上；文件本身不删除，可直接继续编辑。
- `Delete` 使用独立确认框，确认后删除文件并 reload。

---

## 8. 代码形状

```text
mods/collie-settings/main.js
  System / User 侧栏
  Roles / Playbooks 列表与整文件编辑器
  Runner / Prompt tabs
  Delete 确认框
  Workspace 页面：Applies to 下拉、四个 Task 行、Set for this space · Reset / Inherited from …

lib/definition-files.js
  配置文件路径、ID 安全校验、新文件模板

service/settings.ts
  唯一解析器：层序、精确 id 匹配、默认值、provenance、写入与删键

service/answer-server.ts
  POST /v1/collaboration/reload
  GET /settings/workspace, GET /settings/machines, POST /settings/workspace/write

bin/collie
  roles reload
  settings workspace / settings machines / settings write
```

Settings 不保存第二份 role/playbook 状态：列表来自运行中的 catalog，文件内容来自磁盘原文，保存后只调用一次 reload。
层序只有 `service/settings.ts` 一处解析；Settings 页面与 Task 适配器调用路径都读它。

---

## 9. 只读与可编辑边界

| 层 | 内容 | Settings |
|---|---|---|
| System | Coordinator / Driver 角色定义 | 只读；runner 可配 |
| User | Roles / Playbooks | 可读、可编辑、可新建 |
| User | coordinator / settings / sources / workspaces | 在对应页面配置 |
| 远端机器 | 该机器上的 Space | 工作区页面只读 |
| 推送副本 | `settings.json` 的 `pushed_from` | 拒绝写入 |

Runner 配置（CLI、model、effort）在 Coordinator / Driver 和每个 User Role 的 Runner 区配置，统一写入 `~/.config/collie/settings.json` 的分层 `roles.<role>`，不写进 role 文件。「协作模式」的 Runner 区写 `everywhere.roles.<role>`；某个 Space 要自己的 runner，用 `collie settings write` 写 `spaces[space].roles.<role>`。

运行时消费：service 用唯一解析器按 Space 解析一次，把 task-store 键作为显式参数（`--task-store`）传给 Task 适配器，把 Driver 的 `agent/model/effort` 作为 `collie task add --agent/--model/--effort` 传入；所有局部 role（包括 Reviewer / Verifier）的 runner 都写进 task brief 的 Role catalog，由 driver 按 playbook 启动 role agent 时使用，不进入 Task 命令或 Task 字段；driver 读 catalog 里 `file` 的正文，把正文（不是路径）作为 role agent 的 prompt。适配器不再自己解析这些键。配置按 spawn 读取，不需要重启 service。

已配置的 Runner 或显式 restart `--argv` 优先。系统模板中的 `command: claude` 只是缺省与恢复 fallback，不覆盖已配置 runner；`collie coordinator restart` 会读取 Coordinator 模板的 `command` 来重建命令，因此该字段是运行时契约，不能当作无用 frontmatter 删除。

---

## 10. 连接页面（Push / Pull）

「连接」下有两个列表项：**Push** 与 **Pull**（侧栏列表，不是 tab；两者读同一份快照，切换不重新加载）。外部事件只由 service **拉取**：没有 webhook 入站面，也没有需要公网可达的端点。

### Push
已经说 Collie Event 契约的客户端（IM bridge、cron runner、自己的脚本）。**任何 `POST /v1/ingress` 都要带 app key，没有 key 一律 401；Collie 只有一个 HTTP API（端点在 `state/api.json`），没有 Unix socket。**

- **Apps**：每张卡是名称 + `Rotate` + `Remove`（danger，带确认弹窗）+ On/Off，下面一行 `Space: <space> · key <prefix>…`、一行 Recent（`last event` 与 accepted / merged / duplicate / refused 计数）、出错时红字 `error: …`。每个 app 只能把事件投进它自己的 Space。
- **Create app**：名字 + Space 下拉（同一个 `spaceMenu`）。页面自己生成 key（`collie_sk_…`），通过 `settings-write.json` 交给 service，**只保存哈希与前缀**；创建后弹窗一次性显示明文 key 并给 `Copy`，关掉就只剩掩码，丢了就 `Rotate`。
- **How to send an event**：两个 tab（`CLI` / `HTTP`），内容随选中的 app 填好：
  - CLI：`export COLLIE_INGRESS_KEY=<key>` → `collie intake event --file event.json --token-env COLLIE_INGRESS_KEY`
  - HTTP：`curl -X POST http://<host>:<port>/v1/ingress -H "Authorization: Bearer $COLLIE_INGRESS_KEY" -H 'content-type: application/json' --data @event.json`
  - 两个 tab 都给出最小 envelope `{"source","event","subject","revision","space"}`；`revision` 必填（身份 = 对象 + 版本），`native_id` 不再是身份也不进正文；正文由 Collie 落成 `data_ref`，发送方不用写文件。
- 旧配置里的 `clients` 段不再校验，页面会列出它们并要求用 app 重建。

### Pull

Collie 主动读的外部系统，按 **Space** 分组：顶部是和工作区「Applies to」同一个 Space 下拉（通用 `spaceMenu`，Pull 用 `pull-scope-*`，没有 Everywhere）。

- **Connections**（所有 Space 共用）：provider（首期 `gitlab`）、`api_base_url`、`token_ref`。`token_ref` 是 vault 里的名字（`collie secret list`），页面只写名字，**不显示也不回写 token 值**；service 读 vault。
- **Sources in \<Space\>**：只列读进这个 Space 的 source。字段是 `connection`、`kinds`（`merge_request` / `issue`）、`repos`、`states`（`opened` / `closed` / `all`）、`every`（`60s` / `2m`）、默认 `space` 与 `space_map`（repo → space）、`repo_dirs`（repo → 本地目录，**只声明不推断**）、`include` / `exclude`（labels / authors / assignees / draft / bot；命中就不建 Case）；`Add source` 预填当前 Space。每张卡有 `Poll now`、状态行（上次轮询 + 计数）、`→ this Space: <repo> (space_map | default space)`，以及最近错误。
- **Unmapped repositories**：配了但没有 Space 的 repo 会被列出来 —— 它们会被拒绝并通知。
- 没有任何 connection 时，页面给出三步引导：GitLab 只读 token（`read_api`）→ `collie secret set <name>` → 建 connection 与 source → `Poll now`。

### 轮询语义

每轮读 `updated_after = now - lookback`（lookback = `max(2 × every, 5m)`），对象的 `key` 来自它自己的状态（`对象@updated_at`），所以重复读到是 `duplicate`、漏一轮下一轮自愈，**不留游标**。`revision` 声明为 `{ kind: "updated_at", value }`。

### 状态与命令

`settings-snapshot.json` 的 `ingress` 段带 `connections` / `sources` / `clients` / `activity`（每个 source 与 client 的计数、上次时间、最近错误）/ `listener`（TCP 监听的 host:port，没开就是 null）。`Poll now` 写进 `settings-write.json`，service 在下一个 tick 执行；`collie source poll [name]` 与 `collie source list` 是同一能力的 CLI；`collie doctor` 会报出每条 source 的上次轮询与错误。
