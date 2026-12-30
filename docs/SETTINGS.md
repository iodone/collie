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
  Assistant
  Driver
────
User
  Roles
  Playbooks
```

- `System` 下的 Assistant / Driver 是固定系统角色，定义不可覆盖；页面只调整它们的 runner 配置。
- `User` 下的 Roles / Playbooks 全部来自 `~/.config/collie/`，可编辑、可新建。
- 「工作区」四组：`Incoming`、`Task`、`Notify`（都按 Space 分层）和 `Machines`（机器层，不随空间）；定义文件本身没有 Builtin / User / Project 三层目录。

---

## 2. 配置路径

```text
System roles
  ~/.local/share/collie/templates/assistant.md
  ~/.local/share/collie/templates/driver.md

User config
  ~/.config/collie/roles/*.md
  ~/.config/collie/playbooks/*.md
  ~/.config/collie/skills/cli/SKILL.md
  ~/.config/collie/assistant.json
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
- Settings 页只按 id 精确匹配；运行时（queue / archive / worktree）用 `kernel/settings.ts`，第三层取 folder 里那个 Space。
- Settings 页只编辑 `tasks` 的四个键：`max_running`（同时在跑的 Task 上限）、`base`（新 Task 从哪个分支拉出）、`start_notes`（driver 开工前要做的）、`finish_notes`（driver 报 ready 前要做的）；`tasks.worktrees`、`branch`、`archive_after` 仍由运行时读取，页面不编辑。
- 通知设置（`notify.level`、`notify.alerts`）走同样三层。`level` 是 `all` / `needs_me` / `off`，只管 Assistant 推给你的东西（Needs your reply）；**Task 永远推**。`alerts: false` 表示这台设备什么都不弹。
- 机器设置（`machine.*`）只有两层：`everywhere.machine` → `machines[<name>].machine`，Space 不是它的层。五个键：`start_memory`、`start_disk`（百分比）、`start_load`（核数的倍数，1 = 100%）、`low_priority`（布尔）、`worker_memory`（GB，0 关）。页面只写 `everywhere.machine`（这些行对每个 Space、每台机器都一样）；`machines[<name>].machine` 仍被解析器读取（手写），生效值来自那一层时页面显示 `Inherited from This machine`。
- 协作设置（`roles.<role>`）走同样三层，逐字段合并。
- Assistant runner 写在 `assistant.json` 的 `everywhere.assistant` 与 `spaces[space].assistant`。
- `base` 在**新建 Task 时**生效；运行中的 Task 保留创建时的快照。配置的分支在这里或 origin 上找不到时，新建 Task 直接失败并提示改设置或传 `--base`。
- Task 在 worktree 里跑，除非 folder 不是 repo 或 `tasks.worktrees: false`；分支名按 `tasks.branch` 模式生成，缺省 `task/{n}-{slug}`。
- Done 的 Task 在 `tasks.archive_after`（默认 7 天）后自动归档（写 `archived`，从默认列表和 Inbox 隐藏）；Inbox 的 Close 只是立即把非 done Task 终结为 `done`，不立即归档，仍留在 Settled 直到自动归档到期。
- 任务层默认值里带 `driver` / `worker` / `assistant` profile，`roleProfile` 读取它们。

固定角色：

```text
assistant / driver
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
  - Runner：工具、模型、思考强度，与 Assistant / Driver 一致，写入 `~/.config/collie/settings.json`。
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

「工作区」左列四组：`Incoming`、`Task`、`Notify`、`Machines`；前三组页头是 `Applies to` 下拉（Everywhere，或某个 Space）；`Machines` 没有下拉，页头只有一句「The same for every space.」。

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
- **Notify** 两行：`Notify`（All / Needs me / Off，只管 Assistant 推的 Needs your reply；Task 永远推）和 `Alerts on this device`（关掉这台设备什么都不弹）。
- **Machines** 五行：`Memory busy above`、`CPU busy above`（核数的倍数，页面按百分比显示和步进）、`Disk busy above`、`Workers run at low priority`、`Memory cap per worker`（GB，0 显示 Off）。这一组没有下拉：这些行对每个 Space、每台机器都一样，写在 `everywhere.machine`。下面的 `This computer` 只读：CPU / Memory / Disk 由 `plugins/machine/sample.ts` 现场读出，不落盘。
- 每行下面只有两种说明：本层有这个键时是 `Set for this space · Reset`（Everywhere 作用域下是 `Set for Everywhere · Reset`），`Reset` 删掉本层的键；本层没有时是 `Inherited from <Default | Everywhere | This machine | This Space>`。
- 直接改值就是写本层的键；清空输入框同样是删键，字段重新继承。
- 远端机器上的 Space、另一台机器自己的机器行，以及被窗口推送过来的副本，在本页**只读**：设置文件属于那台机器，去它的窗口改。
- 角色与 Assistant 的 runner 不在这一页：它们在「协作模式」里配置（写 `everywhere` 层）。

页面不直接读写 `settings.json` / `assistant.json`，也不自己解析层序：

- **读**：页面 `GET /settings/snapshot`（service 把同一份内容写成 `$HOME/.local/state/collie/settings-snapshot.json`）。service 在启动与每次写入之后重写它，内容是每个作用域的解析结果（`workspace.everywhere`、`workspace.<spaceId>`、`machines`）、协作模式要显示的 `collaboration`（Everywhere 的 Assistant runner 与每个角色 runner，带 provenance 和本层是否设置）、Ingress 页要显示的 `ingress`（connections / sources / apps / poll / checks / activity / listener），以及上一次写入的回执 `last_write`。页面自己不打开任何配置文件。
- **写**：页面逐条 `POST /settings/workspace/write`，service 当场应用并刷新快照后返回，页面随后重读。CLI 走 `collie api POST /settings/workspace/write --body …`。
- **所有配置写入只有 service 一个写者**：`settings.json`（task / notify / machine / role）、`assistant.json`（Assistant runner，CLI / effort 的校验和 model 的规整也在 service 一处）、`sources.json`（连接、source 与 client）。
- **例外**：`~/.config/collie/roles/*.md` 和 `playbooks/*.md` 是人自己定义的文件，页面直接写文件，保存后重读 `GET /v1/collaboration`；要让运行中的 catalog 立刻生效需另行 `collie role reload`（`POST /v1/collaboration/reload`）。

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

- 整个文件原样写回。
- 新建时自动选择不冲突的文件名，不覆盖已有文件。
- 文件名必须留在当前目录，不能包含路径分隔符或 `..`。
- 保存后重读 `GET /v1/collaboration`；要让运行中的 catalog 立刻生效需另行 `collie role reload`（`POST /v1/collaboration/reload`）。
- 文件写成功但重读 catalog 失败时，错误留在页面上；文件本身不删除，可直接继续编辑。
- `Delete` 使用独立确认框，确认后删除文件并重读 catalog。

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

kernel/settings-model.ts（经 service/settings.ts 转发）
  解析层序、精确 id 匹配、默认值、provenance、写入与删键

service/answer-server.ts
  POST /v1/collaboration/reload
  GET /settings/workspace, GET /settings/machines, POST /settings/workspace/write

bin/collie
  roles list / roles reload
```

Settings 不保存第二份 role/playbook 状态：列表来自运行中的 catalog，文件内容来自磁盘原文，保存后重读一次 `GET /v1/collaboration`。
层序有两处解析：`kernel/settings-model.ts`（Settings 页面与派发，按 Space id）和 `kernel/settings.ts`（运行时 passes，按 folder 里那个 Space）。

---

## 9. 只读与可编辑边界

| 层 | 内容 | Settings |
|---|---|---|
| System | Assistant / Driver 角色定义 | 只读；runner 可配 |
| User | Roles / Playbooks | 可读、可编辑、可新建 |
| User | assistant / settings / sources / workspaces | 在对应页面配置 |
| 远端机器 | 该机器上的 Space | 工作区页面只读 |
| 推送副本 | `settings.json` 的 `pushed_from` | 拒绝写入 |

Runner 配置（CLI、model、effort）在 Assistant / Driver 和每个 User Role 的 Runner 区配置，统一写入 `~/.config/collie/settings.json` 的分层 `roles.<role>`，不写进 role 文件。「协作模式」的 Runner 区写 `everywhere.roles.<role>`；某个 Space 要自己的 runner，用 `collie api POST /settings/workspace/write --body '{"layer":"space","space":"…","kind":"role","role":"…","key":"model","value":"…"}'`。

支持的 CLI：`claude`（Claude Code）、`codex`（Codex）、`omp`（oh-my-pi）、`pi`（Pi）。Task agent、Assistant runner 与 role runner 都可以选这四者；effort 按各 CLI 自己的档位校验：Claude Code 与 Codex 继续接受原有的 `none`、`lowest`、`ultra` 等旧值，omp 另接受 `off`、`persistent`、`auto`，pi 另接受 `off`。切换 CLI 时，只清空本次写入图层里旧 CLI 才有的 effort；其他图层继承来的不兼容 effort 不会被改动，运行时按该 CLI 的档位忽略（Assistant 与 Task 的启动参数、Role catalog 里的 runner 都会过滤）。权限与启动参数按各 CLI 的能力映射：Claude Code 用 `--permission-mode` / `--dangerously-skip-permissions`，Codex 用 sandbox 与 approval，omp 用 `--approval-mode=always-ask`（Ask）/ `--approval-mode=write`（Auto）/ `--auto-approve`（Full access），pi 没有权限模式与 Fast 档位，相关选择会被忽略。Task 启动时，Claude Code 通过 `--settings` 的 allow 规则、Codex 通过 PermissionRequest hook、omp 通过 `--config` 叠加的 `bash.patterns` 规则放行 Collie 自身命令（`collie task status/ready/show/list`、`collie secret ask/run/list`、`collie alert/feedback`，以及浏览器命令）；其他命令仍按所选权限模式询问。omp 的 headless Assistant 也使用同一份 `--config` 放行叠加层。omp 配置里的 `mode: yolo` 读作 Full access，写回时用 `--auto-approve`（效果相同）。pi 没有权限模式，工具调用不经过这套放行规则。会话恢复：omp 追加 `--resume=<id>`，pi 追加 `--session-id <id>`。

运行时消费：service 用 `kernel/settings-model.ts` 按 Space 解析一次（运行时 passes 用 `kernel/settings.ts`，按 folder 里那个 Space），把 Driver 的 `agent/model/effort` 作为 `collie task add --agent/--model/--effort` 传入，task-store 键由 task 层自己按 folder 与 Space 解析；所有局部 role（包括 Reviewer / Verifier）的 runner 都写进 task brief 的 Role catalog，由 driver 按 playbook 启动 role agent 时使用，不进入 Task 命令或 Task 字段；driver 读 catalog 里 `file` 的正文，把正文（不是路径）作为 role agent 的 prompt。配置按 spawn 读取，不需要重启 service。

已配置的 Runner 或显式 restart `--argv` 优先。系统模板中的 `command: claude` 只是缺省，不覆盖已配置 runner；`collie api POST /assistant/restart` 会读取 Assistant 模板的 `command` 来重建命令，因此该字段是运行时契约，不能当作无用 frontmatter 删除。

---

## 10. 连接页面（Client / 每个 provider 一项）

「连接」侧栏是 `Client`（原生 ingress）加上每个 provider 一项（`GitLab`、`GitHub`）（侧栏列表，不是 tab；读同一份快照，切换不重新加载）。外部事件只由 service **拉取**：没有 webhook 入站面，也没有需要公网可达的端点。

### Client（原生 ingress）
已经说 Collie Event 契约的客户端（IM bridge、cron runner、自己的脚本）。**任何 `POST /v1/ingress` 都要带 app key，没有 key 一律 401；Collie 只有一个 HTTP API（端点在 `state/api.json`），没有 Unix socket。**

- **Apps**：每张卡是名称 + `Rotate` + `Remove`（danger，带确认弹窗）+ On/Off，下面一行 `Space: <space> · key <prefix>…`、一行 Recent（`last event` 与 accepted / merged / duplicate / refused 计数）、出错时红字 `error: …`。每个 app 只能把事件投进它自己的 Space。
- **Create app**：名字 + Space 下拉（同一个 `spaceMenu`）。页面自己生成 key（`collie_sk_…`），通过 `POST /settings/workspace/write`（`kind: "ingress"`）交给 service，**只保存哈希与前缀**；创建后弹窗一次性显示明文 key 并给 `Copy`，关掉就只剩掩码，丢了就 `Rotate`。
- **How to send an event**：两个 tab（`CLI` / `HTTP`），内容随选中的 app 填好：
  - CLI：`export COLLIE_INGRESS_KEY=<key>` → `collie intake event --file event.json --token-env COLLIE_INGRESS_KEY`
  - HTTP：`curl -X POST http://<host>:<port>/v1/ingress -H "Authorization: Bearer $COLLIE_INGRESS_KEY" -H 'content-type: application/json' --data @event.json`
  - 两个 tab 都给出最小 envelope `{"source","event","subject","revision","space"}`；`revision` 必填（身份 = 对象 + 版本），`native_id` 不是身份，也不进正文；正文由 Collie 落成 `data_ref`，发送方不用写文件。

### GitLab / GitHub（每个 provider 一项）

Collie 主动读的外部系统，页面按当前选中的 provider（`GitLab` / `GitHub`）过滤：顶部一张 **Connection** 卡，下面是 **Repositories**，每个仓库一行；页面没有 Space 下拉，Space 是每个仓库自己的。

- **Connection**：`provider`（`gitlab` / `github`）、`api_base_url`、`token_ref`。`token_ref` 是 vault 里的名字（`collie secret list`），页面只写名字，**不显示也不回写 token 值**；service 读 vault。
- **Repositories**：每行一个仓库，带 `Pause` / `Resume`、`Poll now`、删除、`Since` 回填窗口（Save 才写入，留空清除，只用于首次 poll；状态行会写 `backfill pending` 或 `backfilled`）、`Replay`（since / until 窗口立即回放）、状态行（上次轮询 + 计数 + 连续失败次数与首次失败时间）与最近错误；每行有自己的 **Space** 选择器，只写这个仓库的 `space_map[repo]`，不改 source 的默认 Space。没有 Space 的仓库会写明「这个仓库的事件会被拒绝」。
- **Add repository**：输入框 + `+`；已经列出的、没有 connection 的、或被拒绝的写入会在按钮下方给出原因。
- 页面只写 `every`（机器级轮询节奏）、connection 字段与每个仓库的 `space_map`；`kinds` / `states` / 默认 `space` / `repo_dirs`（**只声明不推断**）/ `include` / `exclude`（labels / authors / assignees / draft / bot；命中就不建 Case）留在 `sources.json` 里手写。
- 没有任何 connection 时，页面给出引导：GitLab 只读 token（`read_api`）→ `collie secret set <name>` → 建 connection → 加仓库 → `Poll now`。

### 轮询语义

稳态轮询读 `updated_after = now - lookback`（lookback = `max(2 × every, 5m)`），对象的 `key` 来自它自己的状态（`对象@updated_at`），所以重复读到是 `duplicate`、漏一轮下一轮自愈，**不留游标**。`revision` 声明为 `{ kind: "updated_at", value }`。

source 可以带一个 `since`：只有首次 poll 读这个回填窗口（读成功后记入 poll state 的 `since_applied`，之后回到稳态 lookback；换一个新的 `since` 会再回填一次；回填与显式回放会翻页读完窗口，超出页数上限时在本次结果的 `warnings` 里说明，并把这次回填的 `since_warnings` 记入 poll state，`collie source list` 与 Ingress 行会一直显示，直到换用新的 `since`）。只有读取失败（provider、配置，或展开某个对象的 notes 失败）会让回填保持 pending；窗口里某条对象转换失败或下游拒收不会让整个窗口每轮重读。读失败会让整个窗口在下一轮重读，直到读成功、换用新的 `since` 或清空 `since`——一个持续失败的端点会因此每轮重读整个窗口。`enabled: false` 的 source 不 poll，所以也不算 pending。`paused: true` 的 source 被自动 tick 跳过并在 `pollSources` 的 `polled[name]` 里回答 `{ skipped: "paused" }`；按名字手动 `Poll now` 仍可跑，不带名字的显式窗口回放则跳过 paused source。显式窗口的 `until` 需要同时给 `since`（否则 400 `until requires since`），带窗口时只读 `updated_at` 落在 `[since, until]` 的对象（时间戳不可解析的不算在窗口内）。`ingress.activity.sources[name]` 带健康行：`consecutive_failures`、`first_failure_at`（成功一轮清零）与最近一次 poll 的 `last_warnings`；带 `since` 的 source 在还没 poll 过时也有一行（计数为 0，回填 pending），回填被截断时还会带 `since_warnings`。

### 状态与命令

`settings-snapshot.json` 的 `ingress` 段带 `connections` / `sources` / `apps` / `poll` / `checks` / `activity`（每个 source 与 client 的计数、上次时间、最近错误、`last_warnings`，以及 source 的连续失败次数 / 首次失败时间 / 被截断回填的 `since_warnings`）/ `listener`（API 监听的 host:port）。`Poll now` 直接 `POST /source/poll`，当场执行；CLI 用 `collie source list`、`collie api POST /source/poll`（可带 `since` / `until`）、`collie api GET /ingress`；source 的上次轮询、健康、警告与错误显示在 Ingress 页与快照的 `activity` 里。

`api.json`（0600）保存 `admin_key`：`COLLIE_API_HOST` 不是 loopback 时，除 `/v1/ingress` 外的命令路由都要求 `Authorization: Bearer <admin_key>`，CLI 自动从 `api.json` 读取并发送；loopback 上不需要 key。
