# collie 安装与排障

## 路径模型

安装器把 `--root` 当作隔离的 HOME。默认 root 是当前用户的 HOME；指定 root 后，所有写入都限制在该目录内：

| 内容 | root 下的位置 |
| :-- | :-- |
| layout、mods、lib、CLI | `.config/herdr-app/` |
| 用户配置 | `.config/collie/` |
| 公共 helper（`collie` / `collie-sync` / `collie-secret`） | `.local/bin/`；herdr-app 的 `bin/` 也保留一份 |
| 系统提示词 | `.config/herdr-core/templates/` |
| 后台 runtime（service / kernel / plugins / protocol） | `.local/share/collie/` |
| 运行状态与初始 `ruleset.json` | `.local/state/collie/` |
| manifest | `.config/herdr-app/installed.collie.json` |
| 替换备份 | `.config/herdr-app/.collie-backup/<UTC 时间>/` |

安装器不联网，不拉取依赖，也不修改 shepherdr 源码。runtime 保持仓库相对目录，因此 `service/main.ts` 对 kernel、plugins 和 protocol 的相对导入在安装后不变。初始护栏/预算配置从 `protocol/fixtures/ruleset.json` 复制到状态目录；后续本地修改与代码文件一样受 `.new` 保护。`lib/addons/collie.json` 是本 add-on 的元数据，避免覆盖 shepherdr 的 add-on 清单。独立 manifest 文件名也避免覆盖 herdr-app 已有的 `installed.json`。

## 前置依赖

- herdr-app / herdr-core（hc）在 `PATH`；
- `bun`、`git` 在 `PATH`；
- 至少一个已登录的 CLI agent（Claude Code / Codex / oh-my-pi `omp` / Pi `pi`）；
- collie 自带 `collie task` / `collie artifact`（service 自己回答），不要求安装 shepherdr 的 `tasks` / `chat` / `artifacts` add-on；
- 运行期与测试都不需要解释器；
- Inbox 使用独立 layout；条目 详情的 Terminal 用 herdr 的 terminal block，Receipts 用 collie 自有 Receipt 投影；Proof viewer 复用 `collie-artifacts` 的内部渲染实现。

安装器在写入前检查 `bun`、`git`。

## 安装

保留源码 checkout。更新和 doctor 都会使用 manifest 记录的原始路径。

```sh
./install.sh --yes
bin/collie service check
```

隔离安装适合验收，不会读取或写入真实 HOME：

```sh
ROOT=$(mktemp -d)
# 在 $ROOT 内准备 herdr-app / herdr-core 依赖，并将依赖命令放入 PATH。
./install.sh --root "$ROOT" --yes
bin/collie service check --root "$ROOT"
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
collie service enable      # 写 unit 并启动（真实 HOME）
collie service health       # GET /health: pid/uptime/state/task；task lane 降级时退出非零
collie service stop
collie service disable
```

`/health` 的 `task` 记录 `/task` 看门狗状态：`ok`、`in_flight`，以及失败时的 `error` / `verb` / `at`。正常命令应在约 1 秒内返回；卡住时服务端看门狗默认 10 秒后返回 504，CLI 侧 15 秒后放弃（比服务端多 5 秒，让 504 先到），`collie service health` 以非零退出。超时之后新发起的命令一旦成功，health 即恢复为 `ok: true`，即使那个卡住的 handler 仍未落地（`in_flight` 会继续计数）。超时可用 `COLLIE_TASK_TIMEOUT_MS`（毫秒）同时配置服务端与 CLI。

### /task 卡死与 assistant 队列冻结的根因

- `/task` 在 service 的单线程事件循环里执行，路径上有大量同步子进程（git、pgrep、lsof、herdr-app、hc 等）和没有上限的异步子进程（runtime runner、artifact spawn）。任何一条挂住都会阻塞整个事件循环或让 handler 永不返回；看门狗定时器在同步阻塞期间也无法触发。修复是给这些调用统一加有界超时（同步子进程用 SIGKILL，避免忽略 SIGTERM 的子进程拖住事件循环），并让超时的命令把 task lane 标成 degraded；同步超时通过错误文案识别并同样标脏。
- assistant 队列冻结有三层原因：runner 自己忽略 `timeoutMs` 时外层没有强制取消；Claude `--output-format json` 的单条 `type:"result"` 没被当作完成信号，子进程一直等到自己退出；超时只发 SIGTERM。现在 per-turn 超时会 SIGKILL 子进程、释放同 space 队列，失败的 lane 以 owed 状态关闭，下一轮 cooldown 后重试。
- 已安装的 `collie-install` 在自身旁边没有 `addons.json` 时把源码目录解析成 `~/.local`，导致 `service install` 找不到源码 checkout。现在回退到 manifest 记录的 source；两者都没有时明确报缺 `addons.json` 与 source checkout。`service start` 在 unit 未安装时提示先跑 `service enable`，unit 存在但 launcher 失败时保留 launcher 的退出码和输出。

隔离 root 的 `service enable` 只写 unit，不调用 launchctl/systemctl。

隔离 root 必须同时隔离进程的 HOME，否则服务会回到真实 HOME 找状态：

```sh
HOME="$ROOT" \
HERDR_INBOX_STATE="$ROOT/.local/state/collie" \
HERDR_INBOX_RULESET="$ROOT/.local/state/collie/ruleset.json" \
bun "$ROOT/.local/share/collie/service/main.ts"
```

看到 `collie service ready` 后，服务按秒消费状态目录的 `incoming/*.json`，并把已消费文件改名为 `.done`。窗口不是后台的运行前提；停止窗口不会停止这个进程。

## 命令接管与失败语义

- 运行期命令必须经过 service，由 service 自己执行。service 不可用时，状态变更命令直接失败。
- `collie task` 转发参数时保留调用方 `--folder`；未显式传入时由 CLI 补当前目录，避免 service 进程 cwd 改变 Task 的解析位置。
- orphan Task 在 `add / start / ready / accept / done` 时先建立 Decision 关联，再执行命令；读取型 `list / show` 不产生隐式状态变化。
- 每次 ready 以 `task_ref + ready_at` 幂等。adapter 已 ready 但 Receipt 未提交时，重试读取同一 ready 并补齐同一 Receipt，不重复新建；service 重启后按该键恢复。
- 每轮 ready 都生成独立 Receipt，保留 summary / details / proof、started_at / ready_at / received_at。Task 当前字段只表示最新状态，不能替代多轮历史。
- Receipt 写入失败不伪装交付成功；返回可重试错误，并保留 Task 当前 ready 事实供恢复。
- 恢复扫描补写的重复 Receipt 若 `progress.advanced=false`，只用于去重，不得移除 ready 验收条目、接受 Task 或清除 活跃条目。普通 ready 验收直接来自 Task + Receipt，不需要问人。

## Assistant 与 New / Build

每个 space 有一个 Assistant chat。ingress 的每个 job 使用相同的 Assistant 配置启动一个全新的 headless agent，同一 space 串行执行；不需要 live Assistant terminal，也不保留会话或专用页面。配置位于 `$HOME/.config/collie/assistant.json`：

```json
{
  "everywhere": {
    "assistant": { "cli": "claude", "model": "default", "effort": "high" }
  },
  "spaces": {
    "collie": {
      "assistant": { "cli": "claude", "model": "default", "effort": "medium" }
    }
  }
}
```

Assistant chat 的 picker 记住的选择不写在 `assistant.json`，而在 herdr-app 的
`~/.config/herdr-app/data/assistant-last.json`：下一次空 chat 从那里起步。`assistant.json` 只读
`everywhere.assistant` 与 `spaces[<id>].assistant` 两层。`model: null` 表示用 CLI 自己的默认模型（不加 `--model`）。

space 配置覆盖 Everywhere；未配置有效 `cli` 时不会静默选择另一款 agent。Assistant 输出 `AssistantResult { decision: Decision | null, request: Decision | null, message: string | null }`，至少一个字段非空；`request` 是一条只带一个 `ask` action 的 Decision。service 直接追加有效的 Decision（ask Decision 也作为 Decision 追加），只 dispatch Decision actions；guard 可为精确 Decision action 追加一条 approval ask Decision。自然语言 `message` 只允许交互 Chat，Event 必须为 null。

人的 New / Build 和自由文本 steering 在 assistant chat 里说；Assistant chat 用公开命令交输入：`collie inbox create` 或 `collie chat turn`（只带人的话，判断由 service 跑），并先通过 `collie role list` 读取当前 catalog。现有 Inbox 的 Accept / Reply / Close 和 ask 回复通过 service 写成独立、不可变的人类 Reply；Accept / Close 另写 Task `done`。公开 Reply 命令是 `collie question answer` 与 `collie reply`：结构化 option 结算请求，`--comment` 或无 option 只记人消息。`collie` 安装在 `.local/bin/collie`。Collie 只有一个 HTTP API（`COLLIE_API_PORT`，默认 8787；`COLLIE_API_HOST`，默认 127.0.0.1），端点写在 `~/.local/state/collie/api.json`，CLI 与设置页都从那里读；没有 Unix socket。命令路由（`collie inbox create`、`collie task …`、`collie artifact …`）在 loopback 上不需要 key，`COLLIE_API_HOST` 不是 loopback 时必须带 `api.json` 的 `admin_key`（CLI 自动发送 bearer；`COLLIE_API_URL` 指向同一服务时仍从 `api.json` 取，指向别处时用 `COLLIE_ADMIN_KEY` 显式给）；`POST /v1/ingress` 每次都要 app key。外部系统的事件由 service 轮询拉取，没有 webhook 入站面。

app key：`collie api POST /app '{"name":"<name>","space":"<id>"}'` 打印一次明文 key（配置里只留哈希与前缀）；`collie api GET /apps` 看前缀与活动；`collie api POST /app/rotate '{"name":"<name>"}'` 换 key（被替代的 key 立刻失效）；`collie api POST /app/remove '{"name":"<name>"}'` 立刻停用。要让别的机器访问，把 `COLLIE_API_HOST` 放到可达地址并自行终结 TLS（网关或隧道）：非 loopback 时命令路由要求 `api.json` 里的 `admin_key`；Collie 自己只听 HTTP，不要把明文 API 直接暴露到网络上。chat 不经过 ingress。没有配置 assistant 时，New / Build 会明确报错。

事件路径中的 headless Assistant invocation 是 CollieService 内部实现，不是新的正式实体。headless Event 与交互 Chat 都支持 `decision=null` 的 ask Decision（`request` 字段），不得为了提问伪造 dispatch Decision；交互 Chat 用 `collie chat turn` 交人的话，由 service 跑判断。只有完整 envelope 通过 schema、引用和 guard 校验后才追加 Decision（执行动作或 ask）；自然语言 message 不写 Decision。调用等待、失败和重试均不创建 Decision、ask、Todo 或其他 Inbox 条目，也不存在输出前的 pending Todo 投影；重试引用来源 Message / Case。

## 状态与队列

只有实际创建新 Task 或可行动 ask 时才发送一次通知：service 在 `notifications` 表里写一行通知，Inbox 取走即删。续接同一 Task、Todo / Working / Needs you / Settled 投影变化、noop 判断、pending Assistant invocation、内部调用失败、刷新、重启和历史扫描都不通知；已取走的行不会重放，未取走的行在下次 Inbox 打开时仍可提示。

- Decision 是不可变判断：dispatch / continuation / delivery / noop，或唯一的一个 `ask` action（那条 Decision 就是 envelope 的 `request`，Inbox 的 `request_id` 就是它的 id）；记录 why、actions、来源 / Task 等 refs、`decided_by` 和 `decided_at`。Decision 没有生命周期状态，也不包含 Card。
- ask Decision 的 `ask` 含 `kind: question | approval`、prompt、可选 `context_ref`、Task / Receipt refs 和 `action_ref`；`context_ref` 指向不可变 context fact（`collie:fact:context:<id>`）：question payload 含对象 kind/id/url、event revision 与 data_ref、候选 Task ref/状态及续接效果，选项只在 render / 校验时派生为 `continue:<task_ref>`，payload 与 ask 都不保存 options。question ask 可以由 Assistant 产生且不关联 Task；对象上恰好一个活跃 Task 时由 bound / stale gate 直接写 continuation Decision，不再发 question。approval ask 由 service guard 为 Decision 中精确的 guarded action 追加，并以不可变 `action_ref` 链接该 action。
- Reply 是不可变的人类 Message；Receipt 和 Delivery 同样只追加、不改写。自由文本、`--comment` 或不带 option 的回复只记人消息，不结算、不创建 Decision；结构化 question 的 `continue:<task_ref>` 会在同一轮结算并写入续接该 Task 的不可变 Decision，其他情况只有后续 Assistant 判断需要 dispatch / continue / deliver 时才追加 Decision。
- Task 是唯一执行生命周期，只有 `todo / running / ready / done`。Driver 只能把 Task 推进到 `ready` 并提交 summary / details / proof。普通 ready Task + Receipt 直接提供 Accept / Reply / Close suggestions，无需问人；review 的 `collie task ready --verdict fail` 由 service 直接收成 `done`，不产生 Inbox 条目；Accept 执行 `ready → done`，Close 将非 done Task 终结为 `done`。
- 所有 Suggestions（包括 Accept / Reply / Close 和 ask custom choices，如 `continue:<task_ref>`）都只在 render-time 根据当前 Task / ask context 生成，不是 Decision，不持久化，也不是固定 options 或可执行 choice contract；人始终可以发送自由文本或 `--comment`，但它只记人消息、不结算。
- 匹配 `request_id` 且携带非 `later` 结构化 `option` 的 Reply 才是 final Reply；无 option 或 `--comment` 只记人消息，不结算；`later` 只记录 snooze。一条 ask 是否待答复由它和 Reply 事实推导：没有 final Reply、未被后续 ask Decision 的 `supersedes_ref` 取代、未 moot，且当前已晚于所有 later Replies 中最新的 `snooze_until`（没有 later 则立即 pending）时才待答复。snooze 到期后同一条 ask 重新 pending，即使 later Reply 仍存在；UI 展开或本地关闭只是视图状态。
- 结构化回答 question 的 `continue:<task_ref>` 在同一轮结算并在该 Task 上执行 `running → needs-you → running`；`accept` 要求 `receipt_ref`，`drop` / `archive` 结算请求但不续接。绑定 Task 全部 done，或对象（context 对象；绑定 Task 覆盖的对象；两者都没有时，提问来源 input 的对象）最新状态 closed / merged（来自同对象 input 的 `state` / `merge_status`，或同对象 merged / closed Delivery）后，关联 question 标为 moot、不再 pending；moot 后的迟到回复只作历史，也不把 moot 变回已结算。
- Inbox active items 只来自 Task 和 pending ask Decisions。pending Assistant invocation、noop 判断、内部 invocation failure 和已被取代的历史不创建 活跃条目；orphan Task 与没有 Task 的有效 question ask 仍保持可见。
- Inbox 条目的 Todo / Working / Needs you / Settled 是 Task、pending ask Decision、Reply、Receipt、Delivery、live agent 与 UI Suggestions 的只读投影，不写回 Ledger 或 task store。精确规则见 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md)；running 且 live agent 明确 `needs/stopped` 时为 Needs you，idle terminal 不算活跃工作。
- Inbox 是 Ledger 与 task 库的用户态读时投影（`kernel/projection.ts`），包含 Task 和 pending ask Decisions，**不是**内部调用记录或全部 Decision 的镜像；Todo / Working 也不是等待 Decision 的队列。
- Inbox 右上角 space 菜单列出 `All` 和全部 space，当前项带对勾；选择具体 space 与左侧一样直接切换当前 space，选择 `All` 则展示全部 条目。
- Settled 必须同时满足 Task `done` 和没有 current pending ask；Task done 但仍有 pending ask 时不投影 Settled。Accept / Close 由 human Reply + Task `done` facts 保存，不创建 Decision。Task finalization 不代替人写 Reply 或取代 linked asks；只有显式 final non-later 结构化 Reply 或显式 superseding ask Decision 才能结算。绑定 Task 全部 done 或对象（context 对象、绑定 Task 覆盖的对象，或独立 question 的来源对象）closed / merged 后 question 标为 moot、不再 pending，迟到回复只作历史；未 moot 的 pending ask 仍优先于 Task done。打开或展开 Card 的 `ack` 不等于回复、验收或授权。
- 条目 默认打开最左侧 Detail，展示 Task 元信息、pending ask / 等待原因、Decision / Reply / Delivery history 和紧凑交付摘要；每条时间线记录可进入对应 Receipt。Receipts 是独立 tab，展示完整交付列表和回执详情。Terminal 指向 driver，reviewer / verifier / custom role 使用详情内的 Role / Agent tabs，不自动创建主页面 Herdr tab。Proof 通过现有 viewer 展示，不从日志或时间窗口推断。
- Task 动作可由 Assistant 写 `Decision.run.kind = build | review | verify` 作为可选的不可变元数据；Inbox 只显示统一 Working，不从 role 或 playbook 推断二级阶段。
- 用户 policy 在 Settings › Incoming 里写（Everywhere 或某个 Space），由 service 存进 `~/.config/collie/settings.json` 的 policy 层，assistant 只读。
- `ruleset.json` 的 `budget.per_hour` 控制唤醒预算，默认每 60 分钟滑动窗口 100 次。预算耗尽不会伪造 pending Decision、ask 或新 Task：已有 `todo` Task 继续按 Todo 可见，没有 Task 的内部等待不生成 活跃条目。Todo 提供 Reply / Close；Reply 默认建议“立即执行这个任务”，点击建议本身不创建 Decision，由 Assistant 判断后才可追加引用当前 Task 的新 Decision；Close 将当前 Task 终结为 `done`。`max_hops` 与 `ask_first` 护栏需要授权时追加 approval ask Decision。

## ask、Reply 与验收

ask 回复、普通验收与选择通过不可变 Reply 和 Task facts 完成，不经过 shepherdr 原生 Accept，也不修改 Card：

```bash
# 结构化回答一条 question ask（--request-id 就是那条 ask Decision 的 id）；
# 选项由 context payload 在 render 时派生，如 continue:<task_ref>；独立 question 为 answer。
collie reply --request-id dc_xxx --option continue:COLL-42 --turn-id turn-201

# 只是评论或补充信息：只记人消息，不结算请求。
collie reply --request-id dc_xxx \
  --message "采用方案 B，并保留现有接口" --comment --turn-id turn-201b

# 高风险授权必须精确匹配 approval ask。
collie question answer --request-id dc_xxx --option accept --turn-id turn-202
collie question answer --request-id dc_xxx --option later \
  --snooze 2026-11-18T09:00:00Z --turn-id turn-203

# 普通 ready Task 无需问人，可直接接受或 Close（线上 option 仍是 archive）。
collie question answer --task COLL-42 --receipt rc_xxx \
  --option accept --turn-id turn-204
collie question answer --task COLL-42 --option archive --turn-id turn-205

# 普通 Task steering 不需要 request_id。
collie question answer --task COLL-42 --receipt rc_xxx \
  --message "继续修改：补充边界条件检查" --turn-id turn-206
```

- Reply 是不可变的人类 Message，可携带 `request_id`、Task / Receipt refs、option、message 和 `snooze_until`，并以 `turn_id` 幂等。回答一条 ask 时携带 `request_id`（= 那条 ask Decision 的 id）；普通 Task steering 不需要。点击 Reply 或 Suggestion 本身不创建 Decision。
- 所有 Suggestions 仅是 render-time 提示，不持久化，不是固定 options 或执行凭证。自由文本 / `--comment` 始终可以发送，但只记人消息、不结算 question；approval ask 则由 service 校验结构化 final Reply，不能靠自然语言或 Suggestion 放行。
- 对 `ready` Task 选择 Accept 时，service 写入 human Reply 并自己执行 accept，只执行 `ready → done`。Task ready + Receipt 直接产生 Accept / Reply / Close suggestions，不要求先问人或先有 Assistant Decision；Accept 不创建 PR，也不以 merge / comment / close 或其他 delivery 为前提。
- Inbox 选择 Close（`option: "archive"`）时，service 写入 human Reply 并将关联的非 done Task 推进到 `done`，保留全部交付证据。Accept / Close 不写 Decision，也不要求后续 Assistant invocation。finalization 不代替人写 Reply 或取代 linked asks；只有显式 final non-later 结构化 Reply 或显式 superseding ask Decision 才能结算。绑定 Task 全部 done 或对象（context 对象、绑定 Task 覆盖的对象，或独立 question 的来源对象）closed / merged 后 question 标为 moot、不再 pending，迟到回复只作历史；未 moot 的 ask 继续 pending。Settled = Task `done` 且没有 current pending ask。
- 选择返工或继续执行时，Reply 本身仍只是 Message；Assistant 判断需要继续后才追加引用同一 Task 的新 Decision，可带 `supersedes_ref`，service 再对同一 Task 执行 start，形成 `ready → running`。terminal 已移除的 stopped-running Task 也通过 `start` 原地恢复，不换 Task ref，不生成同 ID Decision revision。
- service guard 为需要高风险授权的 Decision action 追加一条 approval ask Decision，并以不可变 `action_ref` 链接该精确 action。只有那条 ask 仍 current、unsuperseded、未 snooze 且有效，并通过 `request_id + action_ref` 校验的结构化 final Reply 才能授权 delivery。对 superseded 或 snoozed ask 的 late Replies 只保留为历史，绝不执行 guarded action。失败可用 `collie decision deliver --decision <id>` 重试同一已授权 `emit_command`，重试时重新确认授权仍有效。这条授权路径与 Task accept 分离，delivery 不改变 Task state；merged / commented 等状态来自 Delivery facts。
- 一条 ask 是否 pending 只看 final Reply、`supersedes_ref`、是否 moot 与最新 `snooze_until`。final Reply 是匹配 `request_id` 且携带非 `later` 结构化 `option` 的 Reply；无 option / `--comment` 只记人消息，`later` 只 snooze。最新 snooze 到期后同一条 ask 重新 pending，即使 later Reply 仍存在；绑定 Task 全部 done 或对象（context 对象、绑定 Task 覆盖的对象，或独立 question 的来源对象）closed / merged 时 question 标为 moot、不再 pending；打开、展开或本地关闭 Card 只是 UI view state，不写入 Reply、不结案，也不构成授权。
- 恢复扫描写入 `progress.advanced=false` 的重复 ready Receipt 时，Receipt 仅用于去重，不得移除 ready 验收 Inbox 条目或接受 Task。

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

- Assistant pane 只有 `Chat | Terminal`，没有 ingress 会话或专用页面。
- 一次性 Assistant 输出 `AssistantResult { decision, request, message }`，至少一个字段非空；`request` 是一条只带一个 `ask` action 的 Decision；Event 的 message 必须为 null。service 完整校验后直接追加 Decision（ask Decision 也作为 Decision 追加），只 dispatch Decision actions；agent 不写 Ledger/policy，也不直接 spawn。Event 与 Chat 都能返回 `decision=null` 的 ask Decision。CLI 启动失败、envelope 无效或 120 秒内没有结果时，不形成正式 Decision（含 ask），也不创建 活跃条目 或输出前 Todo；错误保留在内部 invocation 记录中，重试引用来源 Message / Case。正常 `spawn_task` 仍由 service 自动执行 Task `add + start`。
- `ask` 只把 `collie.secret.ask.NAME=<why>` 留在该终端上；chat 的卡片（`mods/collie-chat/secret-card.js`）保存后回报 agent「Kept: NAME」，agent 再按名字用。
- 值短于 4 个字符不掩码（否则会把输出里每个字母都替换掉）。

## Assistant 生命周期与恢复

New space 不直接调用无 folder 的原生 `space.new`。所有入口都先打开同一个目录选择器，初始为空；空目录和不存在目录不能创建，选择已有 work dir 后才创建 space，并将同一路径传给 Assistant。推荐目录来自最近 terminal / pane 的 git 根目录，排除两类 task worktrees；Create 由 tab bar 定时消费，短弹窗可滚动。Task / 手动 worktree 统一由 git worktree list 发现、挂载到 Space 下。New/Open 在当前 Space 打开以分支命名的 Terminal tab；仅点击侧栏节点只选择 worktree 并切换 Files。主动创建 Space Terminal 时使用选中路径和 repo 名称，不启动 Assistant。Task 元数据仅补充 ref / state。Task done 时由 adapter 删除干净 worktree，dirty 时保留并报错；选中项被删除时回退到 Space checkout。Close Space 会提示并清理全部 worktrees，任何 dirty / 删除失败都会中止关闭。

Assistant 参考 shepherdr 的 Assistant，但尽量只依赖 herdr-core：

- 每个 space 一个 assistant，tab 固定在最前。
- tab 里先是一个 chat pane，没有 agent；第一条消息才启动。
- agent 是普通 kept terminal：`hc run --bg --no-parent --keep`，停在 chat pane 后面。
- app 关闭不会杀 assistant；herdr-core 会保活终端。
- 电脑关机后，开机由 herdr-core 拉起终端；agent 丢失时由 tick/revive 原地恢复。

恢复语义：

- live assistant 直接接管，不重复启动。
- 持续记录原 argv、cwd、session 和 log。
- kept terminal 退回 shell 时，在同一 terminal 恢复原 session。
- session log 不存在时新建 session，并带 handover，不伪造恢复成功。
- 调度与恢复由 service 每 15 秒执行 `tickTasks()`，包括 `.remote` 与 Assistant 所在机器的远端 tick；窗口只通过 `collie service tick` 触发同一路径，没有旁路的 tick 命令，service 不可用时不提供旁路调度。
- 普通关闭 Assistant Tab 不能直接 `tab.settle`；有 driver 时问 stop/keep，无 driver 也只会关 tab。
- 停止就是显式关闭 tab，或 `hc rm` 掉终端；没有停协调者的命令，因为 service 不做 auto-ensure。
- 也没有确保协调者在的命令；终端被删后不自动重建，人重新打开 assistant tab。

Assistant 的 CLI 用法见 [`CLI.md`](CLI.md)。安装器把 agent 版契约写到 `~/.config/collie/skills/cli/SKILL.md`；Assistant 启动和 Driver brief 渲染时自动注入，不依赖 prompt 自行读取。

运行时观察：

```sh
collie service status
collie service status
herdr-app ls
hc get <assistant>
```

`collie service check` 只检查安装完整性；`collie service status` 才看运行状态。

## 键位合并

`addons.json` 的 `keys` 会并入 herdr-app 的 `keys.json`：

- 空闲键直接添加；已有且值相同的键不改动。
- `--keys keep`：冲突时保留现有值。
- `--keys ours`：备份后使用 add-on 的值。
- `--keys ask`：逐个冲突询问。与 `--yes` 同用时不能隐式选择，遇到冲突会停止；请明确改用 `keep` 或 `ours`。

卸载只删除仍与本 add-on 写入值相同的键，人改过的键会保留。

## 更新与本地修改

```sh
bin/collie service update --yes
bin/collie service check
```

更新会重启这台机器上已安装的 service，让它跑刚装上的代码。`collie service check` 之后仍然报
`running service predates the installed code: restart it`，说明重启没有成功。

更新始终读取安装来源的 checkout，不跟随远端分支，也不从当前命令位置偷换来源。更新行为如下：

| 目标状态 | 行为 |
| :-- | :-- |
| 与已安装的 manifest hash 相同 | 先备份，再替换为新版 |
| 已被本地修改 | 保留原文件，新版写到 `<文件名>.new` |
| 不由 manifest 管理且内容不同 | 拒绝安装；明确使用 `--adopt` 后备份并接管 |
| 已从新版源码移除且未本地修改 | 备份后删除 |
| 已被本地修改 | 保留，doctor 报红 |

有 `.new` 时 doctor 不通过。逐文件比较并人工合并后，再由人决定替换或删除 `.new`；安装器不会猜测合并结果。

每次更新只写内容有变化的受管文件。manifest 记录每个目标相对隔离 HOME 的路径、SHA-256 和权限模式。

## 卸载

```sh
bin/collie service remove --dry-run
bin/collie service remove --yes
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
| Accept 后未 Settled | 确认 Task 为 `ready`、Accept human Reply 已写入、service 成功执行 accept，且 linked asks 已由 final Reply 解决或被后续 ask Decision supersede；accept 不等待 merge 或其他 delivery |
| `Settled` 数量不对 | 按 [`TASK-LIFECYCLE.md`](TASK-LIFECYCLE.md) 检查 Task `done`、pending ask 与 live-agent 投影；打开 Card 的 `ack`、内部 invocation failure 和 noop 都不终结 Task，也不创建 活跃条目 |
