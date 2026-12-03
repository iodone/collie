# protocol/

这里是 [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) 的可执行协议。设计以架构文档为准。
当前协议直接切到 `urn:collie:decision:v2` 和 Request / Reply 模型，不读取或迁移旧 Decision / Card 生命周期数据。

## 对象

| 对象 | 作用 |
|:--|:--|
| **Message** | 进入 Coordinator 或记录人类答复的一条消息：`source` 为 event 或 human；正文只以 `data_ref` 指路径 |
| **Event** | 外部事实：`source + key` 去重，同对象归并，不可变；它是 `source=event` 的 Message |
| **Case** | 递给 Coordinator 的一次 job：Message + 有界快照 + policy；也是调用失败重试的身份之一 |
| **CoordinatorResult** | `{ decision, request, message }` 结果信封；至少一项非空，让独立 Question Request 无需伪造 Decision |
| **Decision** | `urn:collie:decision:v2` 的不可变执行判断：投递、续接、delivery 或 noop；没有生命周期，也不包含 Request |
| **Request** | 独立不可变的 `question / approval` 人类请求，含稳定 `request_id`；approval 通过 `action_ref` 指向 Decision 的 guarded action |
| **Reply** | `type=human.reply` 的不可变人类 Message；回答 Request 时携带匹配的 `request_id`，不自动生成 Decision |
| **Suggestion** | 根据 Task / Request 现状动态生成的 UI 回复建议，不持久化 |
| **Task** | 唯一的执行状态机：`todo / running / ready / done`；canonical `ref` 贯穿 spawn、adopt、Receipt 与 Artifact |
| **Receipt / Delivery** | 不可变的 ready 交付与外部动作事实 |
| **Work** | `Task + pending Request + live agent` 的只读投影，不是另一个持久状态机 |
| **Card** | Work / Request / Reply / Suggestion 的无状态渲染，不保存 `open / answered / closed` |
| **Policy** | 内置默认 policy + 用户可编辑的 per-space policy（自然语言） |

Card 不是新对象；Queue 也不是新对象，而是 Task 与当前 pending Request 的现算用户态视图。Coordinator 拥有业务判断；service 管理调用、校验、Task、Request / Reply 授权和 Delivery，Driver 不写 Decision。

## 状态与事实

```text
Decision / Request / Reply / Receipt / Delivery: immutable facts
Task:     todo | running | ready | done
Work:     Todo | Working（kind=build/review/verify） | Needs you | Settled
Suggestion / Card: read-only projections
```

- Coordinator 分析中、排队、失败和重试属于 service 内部调用，不是 Decision phase，也不形成 Inbox Work。
- 正式 Decision 只在完整输出通过 schema 校验后写入；CLI 失败、无效输出和超时不产生 waiting Decision。
- Coordinator 可以输出 Decision、独立 Question Request 或自然语言回复；service guard 可以为 Decision 动作写独立 Approval Request。headless Event 和交互式 Chat 都使用 CoordinatorResult 信封，service 分别追加 Decision / Request，只有 Decision actions 进入分发，message 只回到 Chat。
- 点击 Reply 只写人类 Message。只有后续 Coordinator 决定投递、续接或 delivery 时才产生新 Decision；回答问题本身不产生 Decision。
- 普通 ready 验收不需要 Request，Task `ready` + Receipt 直接生成 Accept / Reply / Archive Suggestions。
- Driver 只推进到 `ready`；Accept、Archive 或明确 drop 由 service 根据 Reply 终结为 `done`，rework 通过 `start` 复用同一 Task。外部 merged / commented 等结果来自 Delivery facts。
- `failed` 不是 Task 状态。执行中断通过 Task running + stopped 事实显示 Interrupted；需要结构化选择时新增 Request。
- Pending Request 是“Request 已写入、没有 `option != later` 的最终 Reply、未被替代且最新 snooze 已过期或不存在”。`later` 只暂停到 `snooze_until`，不是最终答复。
- UI 展开、收起和本地关闭只是视图状态，不是 Reply，不改变 Task 或授权事实。
- 续接写入新的不可变 Decision，引用同一 Task，可选 `supersedes_ref` 指向旧 Decision；已有 Task 的续接不得再次 `spawn_task`。
- `run.kind = build / review / verify` 只描述 Task 当前动作，不是状态或去重身份。
- 预算或依赖等待由 Task `todo` 与 hold / dependency metadata 表达，不需要 Decision `open`。
- Inbox 只从 Task 和当前 pending Request 形成活跃条目；noop、调用失败和被替代的历史只保留事实记录。

## 不变量

1. **事件不可变**：Event 只追加；外部正文不拼进提示词。
2. **判断不可变**：Decision 写入后不通过 revision 改变状态；续接创建新的 Decision。
3. **答复不可变**：Reply 通过 `request_id` 对应原 Request；高风险授权要求原 Approval Request 仍 current、未替代且未 snooze，Reply 为最终 accept，并匹配原不可变 guarded action。迟到 Reply 只保留历史，不执行失效动作。
4. **一个判断者**：每 Space 一个 Coordinator；没有第二个 dispatcher。
5. **一个执行状态机**：只有 Task 持有执行生命周期；Work 四态是投影。
6. **一个 Message 契约**：事件和人的消息共用 Message envelope；人的消息不伪造 Event。
7. **policy 是人的**：Coordinator 只能起草，不能自改。
8. **所有外部事件过 Coordinator**：外部事件统一交给 Coordinator 判断。
9. **hops 熔断**：超过上限只记录来源并由 service guard 写 Request，不继续派发。
10. **无兼容分支**：不保留旧 Decision / Card 生命周期、dual-read、dual-write、迁移器或旧恢复逻辑。
