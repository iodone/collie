# collie 安装与排障

## 路径模型

安装器把 `--root` 当作隔离的 HOME。默认 root 是当前用户的 HOME；指定 root 后，所有写入都限制在该目录内：

| 内容 | root 下的位置 |
| :-- | :-- |
| layout、mods、lib、CLI | `.config/herdr-app/` |
| 用户配置 | `.config/collie/` |
| 公共 helper（`collie` / `collie-sync` / `collie-secret`） | `.local/bin/`；herdr-app 的 `bin/` 也保留一份 |
| Task adapter（`collie-task`） | 仅 `.config/herdr-app/bin/`，不加入公共 PATH。mod 只通过 `lib/collie-client.js` 出门；client 在 Herdr 的 bridge 上运行已安装的 `collie`（mod 自己没有网络） |
| 系统提示词 | `.local/share/collie/templates/` |
| 后台 runtime（service / kernel / plugins / protocol） | `.local/share/collie/` |
| 运行状态与初始 `ruleset.json` | `.local/state/collie/` |
| manifest | `.config/herdr-app/installed.collie.json` |
| 替换备份 | `.config/herdr-app/.collie-backup/<UTC 时间>/` |

安装器不联网，不拉取依赖，也不修改 shepherdr 源码。runtime 保持仓库相对目录，因此 `service/main.ts` 对 kernel、plugins 和 protocol 的相对导入在安装后不变。初始护栏/预算配置从 `protocol/fixtures/ruleset.json` 复制到状态目录；后续本地修改与代码文件一样受 `.new` 保护。`lib/addons/collie.json` 是本 add-on 的元数据，避免覆盖 shepherdr 的 add-on 清单。独立 manifest 文件名也避免覆盖 herdr-app 已有的 `installed.json`。

## 前置依赖

- Python 3.10+；
- herdr-app / herdr-core（hc）在 `PATH`；
- `bun`、`git` 在 `PATH`；
- 至少一个已登录的 CLI agent（Claude Code / Codex）；
- collie 自带 vendored `collie-task` / `collie artifact`，不要求安装 shepherdr 的 `tasks` / `chat` / `artifacts` add-on；
- Inbox 使用独立 layout；Ticket 详情的 Terminal 用 herdr 的 terminal block，Receipts 用 collie 自有 Receipt 投影；Proof viewer 复用 `collie-artifacts` 的内部渲染实现。

安装器在写入前检查 bundled `collie-task`、`bun`、`git`；不再读取 shepherdr 的 `installed.json`。

## 安装

保留源码 checkout。更新和 doctor 都会使用 manifest 记录的原始路径。

```sh
./install.sh --yes
bin/collie doctor
```

隔离安装适合验收，不会读取或写入真实 HOME：

```sh
ROOT=$(mktemp -d)
# 在 $ROOT 内准备 herdr-app / herdr-core 依赖，并将依赖命令放入 PATH。
./install.sh --root "$ROOT" --yes
bin/collie doctor --root "$ROOT"
```

先看计划而不写文件：

```sh
./install.sh --root "$ROOT" --dry-run
```

安装和更新结束时自动运行 doctor。只有所有文件 hash、可执行权限、layout mods、依赖、状态目录和源码 checkout 都正常，命令才返回 0。

## 启动后台

开发时可直接运行：

```sh
bun "$HOME/.local/share/collie/service/main.ts"
```

正式安装由 systemd user unit / launchd agent 管理：`RunAtLoad` + `KeepAlive`，开机自动拉起。**每台机器只有一个 collie service**，不是每个 space 一个。

```sh
collie service install      # 写 unit 并启动（真实 HOME）
collie service status       # GET /health: pid/uptime/state
collie service stop
collie service uninstall
```

隔离 root 的 `service install` 只写 unit，不调用 launchctl/systemctl。

隔离 root 必须同时隔离进程的 HOME，否则服务会回到真实 HOME 找状态：

```sh
HOME="$ROOT" \
HERDR_INBOX_STATE="$ROOT/.local/state/collie" \
HERDR_INBOX_RULESET="$ROOT/.local/state/collie/ruleset.json" \
bun "$ROOT/.local/share/collie/service/main.ts"
```

看到 `collie service ready` 后，服务按秒消费状态目录的 `incoming/*.json`，并把已消费文件改名为 `.done`。窗口不是后台的运行前提；停止窗口不会停止这个进程。

## 命令接管与失败语义

- 运行期命令必须经过 service；`collie-task` 仅作为 service 的私有 adapter。service 不可用时，状态变更命令直接失败，禁止回退为 adapter 直连。
- `collie task` 转发参数时保留调用方 `--folder`；未显式传入时由 CLI 补当前目录，避免 service 进程 cwd 改变 Task 的解析位置。
- orphan Task 在 `add / start / ready / accept / done` 时先建立 Decision 关联，再执行命令；读取型 `list / show` 不产生隐式状态变化。
- 每次 ready 以 `task_ref + ready_at` 幂等。adapter 已 ready 但 Receipt 未提交时，重试读取同一 ready 并补齐同一 Receipt，不重复新建；service 重启后按该键恢复。
- 每轮 ready 都生成独立 Receipt，保留 summary / details / proof、started_at / ready_at / received_at。Task 当前字段只表示最新状态，不能替代多轮历史。
- Receipt 写入失败不伪装交付成功；返回可重试错误，并保留 Task 当前 ready 事实供恢复。
- 恢复扫描补写的重复 Receipt 若 `progress.advanced=false`，只用于去重，不得移除 ready 验收 Work、接受 Task 或清除 active Work。普通 ready 验收直接来自 Task + Receipt，不需要 Request。

## Coordinator 与 New / Build

每个 space 有一个 Coordinator chat。ingress 的每个 job 使用相同的 Coordinator 配置启动一个全新的 headless agent，同一 space 串行执行；不需要 live Coordinator terminal，也不保留会话或专用页面。配置位于 `$HOME/.config/collie/coordinator.json`：

```json
{
  "everywhere": {
    "coordinator": { "cli": "claude", "model": "default", "effort": "high" }
  },
  "spaces": {
    "collie": {
      "coordinator": { "cli": "claude", "model": "default", "effort": "medium" }
    }
  },
  "chat": { "agent": "claude", "model": null, "effort": null, "fast": false, "perm": "plan" }
}
```

`chat` 是 Coordinator chat 的 picker 记住的选择：下一次空 chat 从这里起步，首条消息按它启动。`model: null` 表示
用 CLI 自己的默认模型（不加 `--model`）。它只属于聊天，和一次性 Coordinator 的 `everywhere.coordinator` 相互独立。

space 配置覆盖 Everywhere；未配置有效 `cli` 时不会静默选择另一款 agent。Coordinator 输出 `CoordinatorResult { decision: Decision | null, request: Request | null, message: string | null }`，至少一个字段非空。service 直接追加有效的 Decision 和 / 或 Request，只 dispatch Decision actions；guard 可为精确 Decision action 产生独立 Approval Request。自然语言 `message` 只允许交互 Chat，Event 必须为 null。

人的 New / Build 和自由文本 steering 在 coordinator chat 里说；Coordinator chat 通过公开命令提交 CoordinatorResult：`collie ticket create` 或 `collie coordinator commit`，并先通过 `collie roles list` 读取当前 catalog。现有 Inbox 的 Accept / Reply / Archive 和 Request 回复通过 service 写成独立、不可变的人类 Reply；Accept / Archive 另写 Task `done`。公开 Reply 命令是 `collie reply`，不改写 Decision。`collie` 安装在 `.local/bin/collie`。Collie 只有一个 HTTP API（`COLLIE_API_PORT`，默认 8787；`COLLIE_API_HOST`，默认 127.0.0.1），端点写在 `~/.local/state/collie/api.json`，CLI 与设置页都从那里读；没有 Unix socket。命令路由（`collie ticket create`、`collie task …`、`collie artifact …`）不需要 key；`POST /v1/ingress` 每次都要 app key。外部系统的事件由 service 轮询拉取，没有 webhook 入站面。`/request`、`/message` 与 `collie-request` 已删除。

app key：`collie app create <name> --space <id>` 打印一次明文 key（配置里只留哈希与前缀）；`collie app list` 看前缀与活动；`collie app rotate <name>` 换 key（旧 key 立刻失效）；`collie app remove <name>` 立刻停用。要让别的机器发事件，把 `COLLIE_API_HOST` 放到可达地址并自行终结 TLS（网关或隧道）——Collie 自己只听 HTTP，而且命令路由不带鉴权，所以不要把 API 直接暴露到网络上。chat 不经过 ingress。没有配置 coordinator 时，New / Build 会明确报错，不会降级到 shepherdr Assistant。

事件路径中的 headless Coordinator invocation 是 CollieService 内部实现，不是新的正式实体。headless Event 与交互 Chat 都支持 `decision=null` 的独立 Question Request，不得为了提问伪造 Decision；交互 Chat 用 `collie coordinator commit` 提交 envelope。只有完整 envelope 通过 schema、引用和 guard 校验后才追加 Decision 和 / 或 Request；自然语言 message 不写 Decision。调用等待、失败和重试均不创建 Decision、Request、Todo 或其他 Inbox Work，也不存在输出前的 pending Todo 投影；重试引用来源 Message / Case。

## 状态与队列

只有实际创建新 Task 或可行动 Request 时才发送一次通知：service 写入 `$HOME/.local/state/collie/notifications/<work-or-request.id>.json`，Inbox 读取后立即消费删除。续接同一 Task、Todo / Working / Needs you / Settled 投影变化、noop 判断、pending Coordinator invocation、内部调用失败、刷新、重启和历史扫描都不通知；已消费文件不会重放，未消费文件在下次 Inbox 打开时仍可提示。

- Decision 只表示 dispatch / continuation / delivery / noop 的不可变判断，记录 why、actions、来源 / Task 等 refs、`decided_by` 和 `decided_at`。Decision 没有生命周期状态，也不包含 Question、Approval、Request 或 Card。
- Request 是独立、不可变的人类输入 fact，包含 `kind: question | approval`、`request_id`、prompt、可选 `context_ref`、Task / Receipt refs、`action_ref` 和 `supersedes_ref`。`context_ref` 指向 UI 用于推导 choices 的不可变来源 facts；Request 不保存 reply options 或 Suggestions。Question Request 可以由 Coordinator 产生且不关联 Task 或 Decision；Approval Request 由 service guard 为 Decision 中精确的 guarded action 产生，并以不可变 `action_ref` 链接该 action。
- Reply 是不可变的人类 Message；Receipt 和 Delivery 同样只追加、不改写。点击 Reply 不自动创建 Decision，只有后续 Coordinator 判断需要 dispatch / continue / deliver 时才追加 Decision。
- Task 是唯一执行生命周期，只有 `todo / running / ready / done`。Driver 只能把 Task 推进到 `ready` 并提交 summary / details / proof。普通 ready Task + Receipt 直接提供 Accept / Reply / Archive suggestions，无需 Request；Accept 执行 `ready → done`，Archive 将非 done Task 终结为 `done`。
- 所有 Suggestions（包括 Accept / Reply / Archive 和 Request custom choices）都只在 render-time 根据当前 Task / Request context 生成，不是 Decision，不持久化，也不是固定 options 或可执行 choice contract；人始终可以发送自由文本 Reply。
- 匹配 `request_id` 且携带非 later option，或包含实质回答内容的 Reply 是 final Reply；`later` 只记录 snooze。Pending Request 由 Request 与 Reply 事实推导：没有 final Reply、未被后续 Request 的 `supersedes_ref` 取代，且当前已晚于所有 later Replies 中最新的 `snooze_until`（没有 later 则立即 pending）时才待答复。snooze 到期后同一 Request 重新 pending，即使 later Reply 仍存在；UI 展开或本地关闭只是视图状态。
- Inbox active items 只来自 Task 和 pending Requests。pending Coordinator invocation、noop 判断、内部 invocation failure 和已被取代的历史不创建 active Work；orphan Task 与没有 Task 或 Decision 的有效 Question Request 仍保持可见。
- Work 的 Todo / Working / Needs you / Settled 是 Task、pending Request、Reply、Receipt、Delivery、live agent 与 UI Suggestions 的只读投影，不写回 Ledger 或 task store。精确规则见 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md)；running 且 live agent 明确 `needs/stopped` 时为 Needs you，idle terminal 不算活跃工作。
- `~/.local/state/collie/queue.json` 是 Ledger 与 Task store 的用户态投影，包含 Task 和 pending Requests，**不是**内部调用记录或全部 Decision 的镜像；Todo / Working 也不是等待 Decision 的队列。
- Inbox 右上角 space 菜单列出 `All` 和全部 space，当前项带对勾；选择具体 space 与左侧一样直接切换当前 space，选择 `All` 则展示全部 Ticket。
- Settled 必须同时满足 Task `done` 和没有 current pending Request；Task done 但仍有 pending Request 时不投影 Settled。Accept / Archive 由 human Reply + Task `done` facts 保存，不创建 Decision。Task finalization 不隐式解决或取代 linked Requests；只有显式 final non-later Reply 或显式 superseding Request 才能改变其 pending 状态。打开或展开 Card 的 `ack` 不等于回复、验收或授权。
- Ticket 默认打开最左侧 Detail，展示 Task 元信息、pending Request / 等待原因、Decision / Reply / Delivery history 和紧凑交付摘要；每条时间线记录可进入对应 Receipt。Receipts 是独立 tab，展示完整交付列表和回执详情。Terminal 指向 driver，reviewer / verifier / custom role 使用详情内的 Role / Agent tabs，不自动创建主页面 Herdr tab。Proof 通过现有 viewer 展示，不从日志或时间窗口推断。
- Task 动作可由 Coordinator 写 `Decision.run.kind = build | review | verify` 作为可选的不可变元数据；Inbox 只显示统一 Working，不从 role 或 playbook 推断二级阶段。
- 用户 policy 在 Settings › Incoming 里写（Everywhere 或某个 Space），由 service 存进 `~/.config/collie/settings.json` 的 policy 层，coordinator 只读。
- `ruleset.json` 的 `budget.per_hour` 控制唤醒预算，默认每 60 分钟滑动窗口 100 次。预算耗尽不会伪造 pending Decision、Request 或新 Task：已有 `todo` Task 继续按 Todo 可见，没有 Task 的内部等待不生成 active Work。Todo 提供 Reply / Archive；Reply 默认建议“立即执行这个任务”，点击建议本身不创建 Decision，由 Coordinator 判断后才可追加引用当前 Task 的新 Decision；Archive 将当前 Task 终结为 `done`。`max_hops` 与 `ask_first` 护栏需要授权时产生 Approval Request。
- 旧 Decision / Card 生命周期格式及 Decision 内嵌 Ask / Request 格式不受支持，也没有迁移、dual-read、dual-write、回退或其他兼容层。旧状态的清理或废弃是上线前后的运维操作，不属于运行时恢复逻辑。

## Request、Reply 与验收

Request 回复、普通验收与选择通过不可变 Reply 和 Task facts 完成，不经过 shepherdr 原生 Accept，也不修改 Card：

```bash
# 自由文本回答 Question Request。
collie reply --request-id req_question_xxx \
  --message "采用方案 B，并保留现有接口" --turn-id turn-201

# 高风险授权必须精确匹配 Approval Request。
collie reply --request-id req_approval_xxx --option accept --turn-id turn-202
collie reply --request-id req_snooze_xxx --option later \
  --snooze 2026-11-18T09:00:00Z --turn-id turn-203

# 普通 ready Task 无需 Request，可直接接受或归档。
collie reply --task COLL-42 --receipt rc_xxx \
  --option accept --turn-id turn-204
collie reply --task COLL-42 --option archive --turn-id turn-205

# 普通 Task steering 不需要 request_id。
collie reply --task COLL-42 --receipt rc_xxx \
  --message "继续修改：补充边界条件检查" --turn-id turn-206
```

- Reply 是不可变的人类 Message，可携带 `request_id`、Task / Receipt refs、option、message 和 `snooze_until`，并以 `turn_id` 幂等。回答 Request 时携带 `request_id`；普通 Task steering 不需要。点击 Reply 或 Suggestion 本身不创建 Decision。
- 所有 Suggestions 仅是 render-time 提示，不持久化，不是固定 options 或执行凭证。Question Request 始终允许自由文本 Reply；Approval Request 则由 service 校验结构化 final Reply，不能靠自然语言或 Suggestion 放行。
- 对 `ready` Task 选择 Accept 时，service 写入 human Reply 并调 `collie-task accept`，只执行 `ready → done`。Task ready + Receipt 直接产生 Accept / Reply / Archive suggestions，不要求先创建 Request 或 Coordinator Decision；Accept 不创建 PR，也不以 merge / comment / close 或其他 delivery 为前提。
- Inbox 选择 Archive 时，service 写入 human Reply 并将关联的非 done Task 推进到 `done`，保留全部交付证据。Accept / Archive 不写 Decision，也不要求后续 Coordinator invocation。finalization 不隐式解决或取代 linked Requests；只有显式 final non-later Reply 或显式 superseding Request 才能改变其 pending 状态。Settled = Task `done` 且没有 current pending Request。
- 选择返工或继续执行时，Reply 本身仍只是 Message；Coordinator 判断需要继续后才追加引用同一 Task 的新 Decision，可带 `supersedes_ref`，service 再对同一 Task 调 `collie-task start`，形成 `ready → running`。terminal 已移除的 stopped-running Task 也通过 `start` 原地恢复，不换 Task ref，不生成同 ID Decision revision。
- service guard 为需要高风险授权的 Decision action 创建 Approval Request，并以不可变 `action_ref` 链接该精确 action。只有 Request 仍 current、unsuperseded、未 snooze 且有效，并通过 `request_id + action_ref` 校验的结构化 final Reply 才能授权 delivery。对 superseded 或 snoozed Request 的 late Replies 只保留为历史，绝不执行 guarded action。失败可用 `collie decision deliver --decision <id>` 重试同一已授权 `emit_command`，重试时重新确认授权仍有效。这条授权路径与 Task accept 分离，delivery 不改变 Task state；merged / commented 等状态来自 Delivery facts。
- Pending Request 只看 final Reply、`supersedes_ref` 与最新 `snooze_until`。final Reply 是匹配 `request_id` 且携带非 later option，或包含实质回答内容的 Reply；`later` 只 snooze。最新 snooze 到期后同一 Request 重新 pending，即使 later Reply 仍存在；打开、展开或本地关闭 Card 只是 UI view state，不写入 Reply、不结案，也不构成授权。
- 恢复扫描写入 `progress.advanced=false` 的重复 ready Receipt 时，Receipt 仅用于去重，不得移除 ready 验收 Work 或接受 Task。

## Secrets

`collie-secret` 让 agent 按名字用密钥，值不进口语、日志或 artifact。保险库在 `~/.local/share/collie/secrets/vault.json`（目录 0700、文件 0600；`COLLIE_SECRETS_HOME` 可改位置），与 chat 的 ask card 写的是同一个文件。

```bash
# agent（在其 Collie 终端里）
collie-secret ask GITHUB_TOKEN --why "push the branch"   # 在 chat 里留一张掩码卡，然后结束本轮
collie-secret list                                       # 能用的名字
collie-secret run GITHUB_TOKEN -- git push               # 值只在命令环境里，输出中的值被替换成 [GITHUB_TOKEN hidden]

# 人
printf '%s\n' "$VALUE" | collie-secret set GITHUB_TOKEN --why "push the branch"
collie-secret names --json                               # 只有名字、why、时间，没有值
collie-secret rm GITHUB_TOKEN
```

- Coordinator pane 只有 `Chat | Terminal`，没有 ingress 会话或专用页面。
- 一次性 Coordinator 输出 `CoordinatorResult { decision, request, message }`，至少一个字段非空；Event 的 message 必须为 null。service 完整校验后直接追加 Decision 和 / 或 Request，只 dispatch Decision actions；agent 不写 Ledger/policy，也不直接 spawn。Event 与 Chat 都能返回不带 Decision 的独立 Question Request。CLI 启动失败、envelope 无效或 120 秒内没有结果时，不形成正式 Decision 或 Request，也不创建 active Work 或输出前 Todo；错误保留在内部 invocation 记录中，重试引用来源 Message / Case。正常 `spawn_task` 仍由 service 自动执行 Task `add + start`。
- `ask` 只把 `collie.secret.ask.NAME=<why>` 留在该终端上；chat 的卡片（`mods/collie-chat/secret-card.js`）保存后回报 agent「Kept: NAME」，agent 再按名字用。
- 值短于 4 个字符不掩码（否则会把输出里每个字母都替换掉）。
- 与 shepherdr 的 `herdr-secret` 相比，机器级别（Everywhere / 某台机器 / 某个 space）、远端保管与 FIFO 应答（`serve` / `install --on` / `mark-remote` / `where`）、`env` 子命令都没有移植。

## Coordinator 生命周期与恢复

New space 不直接调用无 folder 的原生 `space.new`。所有入口都先打开同一个目录选择器，初始为空；空目录和不存在目录不能创建，选择已有 work dir 后才创建 space，并将同一路径传给 Coordinator。推荐目录来自最近 terminal / pane 的 git 根目录，排除两类 task worktrees；Create 由 tab bar 定时消费，短弹窗可滚动。Task / 手动 worktree 统一由 git worktree list 发现、挂载到 Space 下。New/Open 在当前 Space 打开以分支命名的 Terminal tab；仅点击侧栏节点只选择 worktree 并切换 Files。主动创建 Space Terminal 时使用选中路径和 repo 名称，不启动 Coordinator。Task 元数据仅补充 ref / state。Task done 时由 adapter 删除干净 worktree，dirty 时保留并报错；选中项被删除时回退到 Space checkout。Close Space 会提示并清理全部 worktrees，任何 dirty / 删除失败都会中止关闭。

Coordinator 参考 shepherdr 的 Assistant，但尽量只依赖 herdr-core：

- 每个 space 一个 coordinator，tab 固定在最前。
- tab 里先是一个 chat pane，没有 agent；第一条消息才启动。
- agent 是普通 kept terminal：`hc run --bg --no-parent --keep`，停在 chat pane 后面。
- app 关闭不会杀 coordinator；herdr-core 会保活终端。
- 电脑关机后，开机由 herdr-core 拉起终端；agent 丢失时由 tick/revive 原地恢复。

恢复语义：

- live coordinator 直接接管，不重复启动。
- 持续记录原 argv、cwd、session 和 log。
- kept terminal 退回 shell 时，在同一 terminal 恢复原 session。
- session log 不存在时新建 session，并带 handover，不伪造恢复成功。
- 调度与恢复由 service 每 15 秒执行 `tickTasks()`，包括 `.remote` 与 Coordinator 所在机器的远端 tick；窗口只通过 `collie service tick` 触发同一路径，不再直接执行 `collie-task tick`，service 不可用时不提供旁路调度。
- 普通关闭 Coordinator Tab 不能直接 `tab.settle`；有 driver 时问 stop/keep，无 driver 也只会关 tab。
- 停止就是显式关闭 tab，或 `hc rm` 掉终端；没有 `collie coordinator stop`，因为 service 不做 auto-ensure。
- 没有 `collie coordinator ensure`；终端被删后不自动重建，人重新打开 coordinator tab。

Coordinator 的 CLI 用法见 [`CLI.md`](CLI.md)。安装器把 agent 版契约写到 `~/.config/collie/skills/cli/SKILL.md`；Coordinator 启动和 Driver brief 渲染时自动注入，不依赖 prompt 自行读取。

运行时观察：

```sh
collie status
collie service status
herdr-app ls
hc get <coordinator>
```

`collie doctor` 只检查安装完整性；`collie status` 才看运行状态。`collie-supervisor` 整个删除，不保留公共命令或内部入口。

## 键位合并

`addons.json` 的 `keys` 会并入 herdr-app 的 `keys.json`：

- 空闲键直接添加；已有且值相同的键不改动。
- `--keys keep`：冲突时保留现有值。
- `--keys ours`：备份后使用 add-on 的值。
- `--keys ask`：逐个冲突询问。与 `--yes` 同用时不能隐式选择，遇到冲突会停止；请明确改用 `keep` 或 `ours`。

卸载只删除仍与本 add-on 写入值相同的键，人改过的键会保留。

## 更新与本地修改

```sh
bin/collie update --yes
bin/collie doctor
```

更新始终读取安装来源的 checkout，不跟随远端分支，也不从当前命令位置偷换来源。更新行为如下：

| 目标状态 | 行为 |
| :-- | :-- |
| 与旧 manifest hash 相同 | 先备份，再替换为新版 |
| 已被本地修改 | 保留原文件，新版写到 `<文件名>.new` |
| 不由 manifest 管理且内容不同 | 拒绝安装；明确使用 `--adopt` 后备份并接管 |
| 已从新版源码移除且未本地修改 | 备份后删除 |
| 已被本地修改 | 保留，doctor 报红 |

有 `.new` 时 doctor 不通过。逐文件比较并人工合并后，再由人决定替换或删除 `.new`；安装器不会猜测合并结果。

每次更新只写内容有变化的受管文件。manifest 记录每个目标相对隔离 HOME 的路径、SHA-256 和权限模式。

## 卸载

```sh
bin/collie uninstall --dry-run
bin/collie uninstall --yes
```

卸载删除 hash 仍匹配 manifest 的文件，保留本地修改过的文件。备份与 `.local/state/collie` 始终保留；卸载不会自动恢复旧备份，也不会删除事件或决定台账。

## 回滚

1. 对当前目标再跑一次 `doctor --root "$ROOT"`，保存失败项。
2. 在 `.collie-backup/` 中按时间找到更新前的目录。
3. herdr-app 文件的备份路径相对 herdr-app；模板等外部文件位于备份目录的 `external/` 下。
4. 停止相关进程后，由人把所需备份复制回原路径，再跑 doctor。

不要整目录覆盖备份：其中可能包含多个版本，也可能不含后来新增的文件。

## 同步共享 lib

`lib/<file>` 和 `core/<file>` 是唯一源；`lib/COPIES` 声明哪些 mod 需要副本。不要直接改 `mods/<mod>/lib/` 或 `mods/<mod>/core/` 里的副本。

```sh
bin/collie-sync --check   # 只检查，漂移返回 1
bin/collie-sync           # 同步
bin/collie-sync --check
```

- `lib/<file>` → `mods/<mod>/lib/<file>`；`core/<file>` → `mods/<mod>/core/<file>`。
- 手改过的副本不会被静默覆盖；用 `bin/collie-sync --from <copy>` 把它提升为源。
- `lib/.last/` 记录上次写入内容，已加入 `.gitignore`；安装器不会复制它。
- `--dry-run` 只打印计划；源码 checkout 和 herdr-app 自动识别 root，`.local/bin` 的 helper 默认使用 `$HOME/.config/herdr-app`。
- 隔离 root 显式传 `--root "$ROOT/.config/herdr-app"`。

## 常见故障

| 症状 | 检查 |
| :-- | :-- |
| 安装前报缺依赖 | `PATH`、herdr-app / herdr-core、Collie bundled mods 与 helpers 是否完整；不需要 Shepherdr `chat` add-on |
| 报 unmanaged file differs | 确认文件归属；需要接管时显式加 `--adopt` |
| doctor 报 modified | 文件已偏离 manifest；保留修改或人工恢复，不直接重跑覆盖 |
| doctor 报 pending update | 处理对应 `.new`，不要删除原文件 |
| update 报 source unavailable | 恢复 manifest 中的源码 checkout；不要另换来源静默更新 |
| layout mod 缺失 | 重装 collie（layout 的 mod 都在 `addons.json` 的 `mods` 里），或先修复本包 layout 与 mod 的交付完整性 |
| Accept 后未 Settled | 确认 Task 为 `ready`、Accept human Reply 已写入、service 成功执行 `collie-task accept`，且 linked Requests 已由 final Reply 解决或被后续 Request supersede；accept 不等待 merge 或其他 delivery |
| `Settled` 数量不对 | 按 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md) 检查 Task `done`、pending Request 与 live-agent 投影；打开 Card 的 `ack`、内部 invocation failure 和 noop 都不终结 Task，也不创建 active Work |
