# Collie · Service 内部结构

**核心：** CollieService 是 Task 事实与状态转移的唯一写入者；`vendor/herdr-task/**` 是仓库里的参考实现，没有任何运行期角色。

---

## 1. 分层

`kernel/` 是纯域，`plugins/` 是 IO，`service/` 是服务本身。

```text
kernel/                  # 纯域：无 IO，bun test 直接跑
  ledger.ts              # 不可变事实（append-only）
  ingress.ts  coordinator.ts  brief.ts  message.ts
  args.ts  time.ts       # CLI 参数与时间戳
  settings.ts            # 运行时 settings 解析（第三层取 folder 里那个 Space）
  settings-model.ts      # Settings 页面与派发的解析（第三层按 Space id）
  projection.ts          # queue 投影、lane 绑定、origin 推导
  task.ts                # Task 状态机 todo / running / ready / done 与合法转移
  task-proof.ts          # Proof 模型
  labels.ts              # herdr.* 标签 schema：写、校验、读
  task-status.ts         # 状态 / Work / Attention 推导
plugins/                 # 只做 IO，不做判断
  agent/herdr.ts         # herdr 终端与 Receipt 等待
  agent/coordinator.ts   delivery/*
  state/files.ts         # service 自己的状态文件：ingress / queue / outcomes / notifications / policy
  runtime/runner.ts      # hc / herdr-app / git / magick / tar 的运行与 JSON 读取
  herdr/terminals.ts     # live terminals（hc ls 不带 labels，逐个读）
  herdr/launch.ts  herdr/restart.ts  herdr/sessions.ts
  task/worktree.ts  task/store.ts  machines/remote-install.ts  artifacts/store.ts
service/
  main.ts                # 装配 + 生命周期
  answer-server.ts       # HTTP 面：一个 API，CLI 的命令路由与 ingress 契约都在上面
  flows/                 # 一个公开命令一个文件：校验 → kernel 转移 → 效果 → 落事实
```

| 层 | 允许做 | 禁止做 |
|---|---|---|
| kernel | 纯函数：状态转移、推导、schema 校验 | 任何 IO、任何时间/随机依赖（由参数传入） |
| plugins | 调用 herdr / git / fs，返回事实 | 判断归属、去重、Receipt 时机、决定下一步 |
| flows | 编排一次命令：校验、转移、效果、落账 | 越过 kernel 直接改状态；自己拼标签 |
| main | 装配与生命周期 | 业务判断 |

---

## 2. 不变量

1. **kernel 不 import 任何 plugin。** kernel 的每个转移都能在无 IO 的测试里跑。
2. **plugin 不含判断。** 归属、去重、Receipt 时机只在 kernel / flows。
3. **flows 是唯一写入口。** route、timer、CLI 都只能调 flow。
4. **除 service 外没有常驻进程。** queue、revive、retry、news、settings、reactions、automations、autopilot、home、backup、reach refresh 都在同一个 tick 里按序执行。
5. **标签只经 `kernel/labels.ts` 写。** 读可以分散，写不行。
6. **settings 只经 `kernel/settings.ts` 与 `kernel/settings-model.ts` 读。**

---

## 3. 可观测契约

同一输入序列在同一沙箱里，task 层产生的**六类可观测效果**完全一致（`test/parity-ported.test.ts` 逐字节对着 `test/parity/golden` 比）。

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

## 4. vendor 与跨机器

- `vendor/herdr-task/**` 与 `mods/collie-artifacts/runtime/artifact_adapter.py` 是仓库里的参考实现：安装器不安装它们，运行期不启动它们，没有命令转发给它们，也没有测试运行它们。task 与 artifact 命令由 `service/flows/*` 自己回答，运行期不 spawn 解释器。
- `--on <machine>` 在对端执行 `collie <verb>`（`hc exec --on <machine> -- collie task|artifact|auto|home|…`，远端 tick 是 `collie service tick`），所以对端装的必须是当前版本的 Collie。
- 把连着的机器升到当前版本是 `collie machines sync` 的事：工具在本机稳定 30 秒后、或对端刚连上时同步一次，`--check` 只报告，`--force` 覆盖对端改过的模板。
