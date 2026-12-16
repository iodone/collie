# Collie · Service 内部结构

**状态：** 已完成（第 0–4 期；落地结果见 §8）。
**核心：** CollieService 是 Task 事实与状态转移的唯一写入者；vendor 只作参考留在仓库里，没有任何运行期角色。

---

## 0. 为什么要有这份文档

`docs/ARCHITECTURE.md` §1.2.1 已经规定「CollieService 是运行状态的唯一写入者与查询协调者，adapter 只执行具体操作」。实现没有跟上：

| 现状 | 证据 | 后果 |
|---|---|---|
| vendor 有 41 个子命令，service 契约只覆盖 9 个 | `protocol/task-commands.json` 对比 `vendor/herdr-task/herdr_task/cli.py` | 30+ 条路径绕过 service 写 store、标签和终端 |
| vendor 自派生常驻进程，会自己起 agent、杀终端、写标签 | `launch.py:671` spawn `_track`；`automations.py:740` 的 `cmd_track` 调 `start_again`、`hc kill`、`hc label` | 「resume 还是换新 agent」这类判断发生在 service 之外 |
| 一个 settings 文件、两套解释 | vendor `settings.py:17` 分层解析；`service/main.ts:377` 读根级键 | 同一份配置在两处含义不同 |
| ledger 每次 append 整文件重写，投影全量扫描 | `kernel/ledger.ts:36`；`ledger.decisions` / `messages.filter(...)` | 写入 O(n)，每个投影 O(n) |
| `service/main.ts` 1371 行承担装配、路由、状态、命令 | 单文件 | 移植进来的代码会直接落进 god object |

体量：vendor 10,596 行 / 30 模块；service + kernel + plugins 3,180 行。

本文件只定义**结构与验证方式**，不定义迁移步骤的细节（见 §6）。

---

## 1. 分层

目录沿用仓库已有的分工，不新造层级：`kernel/` 是纯域，`plugins/` 是 IO adapter，`service/` 是服务本身。

```text
kernel/                  # 纯域：无 IO，bun test 直接跑
  ledger.ts              # 不可变事实（append-only）
  ingress.ts  coordinator.ts  brief.ts  message.ts
  args.ts  time.ts       # CLI 参数与时间戳
  settings.ts            # 唯一 settings 解析者
  projection.ts          # queue 投影、lane 绑定、origin 推导
  task.ts                # Task 状态机 todo / running / ready / done 与合法转移（随移植补齐）
  task-proof.ts          # Proof 模型
  labels.ts              # herdr.* 标签 schema：写、校验、读
  task-status.ts         # 状态 / Work / Attention 推导
plugins/                 # 只做 IO，不做判断
  agent/herdr.ts         # herdr 终端与 Receipt 等待
  agent/coordinator.ts   delivery/*
  state/files.ts         # service 自己的状态文件：ingress / queue / outcomes / notifications / policy
  runtime/runner.ts      # hc / herdr-app / git / magick / tar 的运行与 JSON 读取
  herdr/terminals.ts     # live terminals（hc ls 不带 labels，逐个读）
  task/worktree.ts  task/store.ts  machines/remote-install.ts  artifacts/store.ts
service/
  main.ts                # 装配 + 尚未迁移的编排
  answer-server.ts       # HTTP 面，路由不变
  flows/                 # 一个公开命令一个文件：校验 → kernel 转移 → adapter 效果 → 落事实
  # launch / restart / sessions 在 plugins/herdr/{launch,restart,sessions}.ts
```

| 层 | 允许做 | 禁止做 |
|---|---|---|
| kernel | 纯函数：状态转移、推导、schema 校验 | 任何 IO、任何时间/随机依赖（由参数传入） |
| adapters | 调用 herdr / git / fs，返回事实 | 判断归属、去重、Receipt 时机、决定下一步 |
| flows | 编排一次命令：校验、转移、效果、落账 | 越过 kernel 直接改状态；自己拼标签 |
| main | 装配与生命周期 | 业务判断 |

---

## 2. 不变量

Review 按这六条卡，违反即退回：

1. **kernel 不 import 任何 adapter。** kernel 的每个转移都能在无 IO 的测试里跑。
2. **adapter 不含判断。** 归属、去重、Receipt 时机只在 kernel / flows。
3. **flows 是唯一写入口。** route、timer、CLI、shim 都只能调 flow。
4. **除 service 外没有常驻进程。** 不再有自派生的 tracker / scheduler。
5. **标签只经 `kernel/labels.ts` 写。** 读可以分散，写不行。
6. **settings 只经 `kernel/settings.ts` 读。** vendor shim 只读。

---

## 3. 可观测契约

「功能不变」的精确定义：同一输入序列在同一沙箱里，两个实现产生的**六类可观测效果**完全一致。

| # | 效果 | 采集方式 |
|---|---|---|
| 1 | stdout JSON 与退出码 | 进程输出 |
| 2 | task store 内容 | 规范化（排序、去掉时间戳噪声）后比对 |
| 3 | `herdr.*` 标签的增删 | fake `hc` 记录 `label` 调用与终态 |
| 4 | 终端的起与杀 | fake `hc` 记录 `run` / `kill` 的 argv、cwd、parent、labels |
| 5 | 写出的文件 | brief、receipt、worktree 变更的路径与内容摘要 |
| 6 | 对 `hc` 的调用序列 | 记录器按序落事件 |

不在契约内：实现语言、进程数、内部日志、耗时。

---

## 4. 差分 harness

- **沙箱**：临时 store、settings、templates、artifacts，以及 PATH 上的 **fake `hc`**。记录器是 `test/parity/fake-hc.ts`；`test/parity/golden` 里是当时录下的 trace。
- **两个实现各跑一份独立沙箱副本**，同一 fixture、同一脚本化 herdr 状态，然后 diff 六类效果。差异要么是回归，要么进「有意差异清单」。
- **场景夹具**优先于单元测试。一个场景 = 一串命令 + 脚本化的 herdr 状态：agent 正常退出、resume 失败、worktree dirty、`max_running` 满、依赖未满足、远端机器、driver 崩溃。
- **vendor 是 oracle**：迁移期每个 PR 跑 parity 套件；vendor 删除前它就是真值。
- **读路径 shadow**：`list` / `show` / `status` 与 `tick` 的判定可在真实数据上双跑，只记 diff、不采用新结果。写路径不做 shadow。
- **覆盖率闸门**：先测 vendor 在场景套件下的行覆盖；未覆盖的模块不迁移——要么补场景，要么先测使用面再删。
- **有意差异清单**：每条写清旧行为、新行为与理由（例如 `_track` 删除、`.remote/*.secret` 扫描删除、无主终端回收）。

风险最高的是 `launch` / `resume` / `revive`（679 + 302 + 192 行，涉及 session 复用、`herdr.resume`、OSC 7577）；`agents.py`（705 行）只读，风险低。

---

## 5. vendor 处置

| 类别 | 模块（行数） | 处置 |
|---|---|---|
| service 契约路径 | `commands` 706、`agents` 705、`launch` 679、`settings` 426、`tick` 376、`revive` 302、`store` 224、`sessions` 192、`when` 168、`proof` 118、`output` 115、`archive` 80 ≈ 4,300 | 移植进 service |
| shepherdr 移植的外围 | `autopilot` 897、`automations` 821、`machines` 788、`machine` 512、`home` 478、`feedback` 473、`news` 451、`assistant_settings` 248、`takeover` 241、`backups` 206、`queues` 204、`browsers` 130、`reactions` 125 ≈ 6,150 | 先测使用面；无人调用就删，不移植 |

`bin/collie-task` 曾经是 **service 的 HTTP 客户端**（`POST /task`、`/task/tick`、`/task/switch`），过渡期按命令分流。落地时它被删除：`collie task …` 由 `bin/collie` 直接问 service，没有命令再需要回落；`collie vendored` 只剩一个拒绝入口（「the vendored task layer is gone」），vendor 只作为对齐基线留在仓库里。

---

## 6. 分期

| 期 | 内容 | 行为变化 |
|---|---|---|
| 0 | 本文件 + harness 骨架（记录器 + 首批场景） | 无 |
| 1 | service 自身重构：把纯域搬进 `kernel/`、IO 搬进 `plugins/`，`main.ts` 只留装配与编排，现有测试全绿 | 无 |
| 2 | 逐条移植写路径：add / start / status / ready / accept / done / release / rm / config；每条命令同时建立自己的 flow 与 parity 断言 | 无（有意差异除外） |
| 3 | `tick` 收口、删除 `_track`（resume / fallback 进 service）、标签 schema 收口 | 有意差异 |
| 4 | 删除 vendor 逻辑，`collie-task` 变纯转发 shim；外围模块按使用面删除 | 有意差异 |
| 5 | 状态存储统一（sqlite）：ledger / queue / receipts → task store → settings | 无 |

每期独立可合并、独立可回滚；`collie-task` shim 全程可用。

---

## 7. 非目标

- 不做 in-process 的大爆炸替换；#41 的方向保留为「vendor 内部化 + shim 化」的子任务。

---

## 8. 落地结果（2026-12）

### 有意差异清单

vendor 的每个能力要么移植、要么放弃；放弃的逐条记在这里。

| 能力 | vendor 的行为 | service 的行为 | 理由 |
|---|---|---|---|
| 跨 list / 跨机器的 `--depends-on` | 记录依赖，启动时读另一个 list 或问另一台机器 | `add` / `edit` 拒绝：「a task depends on tasks in its own list」；已经带着这种依赖的任务照旧等待（等待侧本来就移植了） | Collie 的公开契约没有这个能力，仓库里零调用；不给 agent 一个半真半假的入口 |
| `bin/collie-task` | 转发 shim | 删除，`collie task` 由 `bin/collie` 直接问 service | 目标是零 vendor 依赖，shim 只会留一条解释器的路 |
| `collie vendored` | 直接运行 vendored task 层 | 删除；入口说「the vendored task layer is gone」 | 同上。vendor 留在仓库里只作参考，没有任何测试运行它 |
| vendor 的 scheduler 常驻进程 | `herdr-automations` + `.scheduler.lock` | 折进 service 的 tick | 不养第二个常驻进程 |
| vendor 独有的 CLI verb（`where` / `unarchive` / `takeover` / `hold-news` / `scheduler`） | `collie-task <verb>` | 没有入口；它们所属的 pass（machines、backup、news、scheduler）都是 service 自己的 | 公开命令面只有 `collie task` 的十二个 verb，仓库里零调用 |
| `autopilot forward` 对旧版远端的重试 | 远端是旧版 herdr-task 时去掉 `--name` / `--space-folder` 再试一次 | 只问那台机器自己的 `collie`（`hc exec --on`） | 远端现在装的是 Collie，没有旧版 herdr-task 了 |
| artifact 的 Python adapter | `mods/collie-artifacts/runtime/artifact_adapter.py` 运行时执行 | 只作参考留在仓库里，没有测试运行它；运行时是 `service/flows/artifacts.ts` | 运行期不 spawn python |

## 8. 落地结果（2026-12）

### 有意差异清单

vendor 的每个能力要么移植、要么放弃；放弃的逐条记在这里。

| 能力 | vendor 的行为 | service 的行为 | 理由 |
|---|---|---|---|
| 跨 list / 跨机器的 `--depends-on` | 记录依赖，启动时读另一个 list 或问另一台机器 | `add` / `edit` 拒绝：「a task depends on tasks in its own list」；已经带着这种依赖的任务照旧等待（等待侧本来就移植了） | Collie 的公开契约没有这个能力，仓库里零调用；不给 agent 一个半真半假的入口 |
| `bin/collie-task` | 转发 shim | 删除，`collie task` 由 `bin/collie` 直接问 service | 目标是零 vendor 依赖，shim 只会留一条解释器的路 |
| vendor 的 scheduler 常驻进程 | `herdr-automations` + `.scheduler.lock` | 折进 service 的 tick | 不养第二个常驻进程 |


第 0–4 期完成，第 5 期（sqlite）没做。`vendor/herdr-task/**` 作为对照基线留在仓库里（Phase D 不在范围内）。

与本文件原计划不同的三处：

- **scheduler 折进 service tick**：没有第二个常驻进程，没有 `.scheduler.lock`，也没有 `ensure_scheduler`；queue、revive、retry、news、settings、reactions、automations、autopilot、home、backup、reach refresh 都在同一个 tick 里按序执行。
- **`bin/collie-task` 删除，而不是留成 shim**：`collie task` 由 `bin/collie` 直接问 service；`collie`、`collie-install`、`collie-secret`、`collie-sync` 都是 bun 程序，`collie inbox` / `collie receipts` 是 `collie` 的子命令，`collie task <verb> --help` 读 `protocol/task-help.json`。
- **外围模块全部移植，没有一个删除**：`autopilot`、`automations`、`machines`、`home`、`feedback`、`news`、`assistant_settings`、`backups`、`queues`、`browsers`、`reactions` 都有 service 自己的 flow（多数在 tick 里按序执行；autopilot / automations / machines / home / feedback / assistants 另有路由）。

验收：`rg 'collie vendored|herdr_task' service plugins kernel bin mods` 为 0；运行期不 spawn python；`test/no-python.test.ts` 在没有 python 的 PATH 上跑完整生命周期与 `--on` 一致性。

### 跨机器：`--on` 要求对端是当前版本的 Collie

`--on <machine>` 现在在对端执行 **`collie <verb>`**（`hc exec --on <machine> -- collie task|artifact|auto|home|…`，以及远端 tick 的 `collie service tick`）；重构前执行的是 `collie-task`。因此**对端必须装的是这次重构之后的 Collie**：一台还装着旧版的机器，它的 `collie` 不认识这些 verb，`--on` 会失败，而不是回落到 vendored 层。

把连着的机器升到当前版本是 `collie machines sync` 的事（service 的 machines pass：工具在本机稳定 30 秒后、或对端刚连上时同步一次，`--check` 只报告、`--force` 覆盖对端改过的模板）。一台从没被同步过的机器不会被自动升级 —— 这是这次重构唯一一条跨版本的行为变化。

对齐基线怎么用：已经不再用。`vendor/herdr-task/**` 与 artifact adapter 作为参考留在仓库里，没有任何测试运行它们；`npm test` 是唯一的门槛，不需要解释器。`test/goldens/**` 与 `test/parity/golden/**` 是当时录下的答案与 trace，移植层仍然逐字节对着它们。
- 状态存储（sqlite）属于独立议题，本文件只要求 `adapters/store.ts` 是唯一持久化入口。
- 不改公开命令面（`collie task` 的十二个命令）、brief 契约与 `herdr.*` 标签的语义。
