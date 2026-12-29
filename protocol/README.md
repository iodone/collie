# protocol/

这里是 [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) 的可执行协议。设计以架构文档为准。
当前协议是 `urn:collie:decision:v2` 与 ask / Reply 模型：问人也是一条 Decision。

## 对象

| 对象 | 作用 |
|:--|:--|
| **Input** | 进入判断面的一条记录（`urn:collie:input:v1`）：外部系统的、人的、任务层的都是它。`origin` 是谁说的（`event` / `human` / `collie`），`source` 是发送者的名字；外部系统的输入按 `source + key` 去重。 |
| **AssistantResult** | `{ decision, request, message }` 结果信封；至少一项非空，让独立提问无需伪造执行 Decision |
| **Decision** | `urn:collie:decision:v2` 的不可变判断：执行动作是投递、续接、delivery 或 noop，问人是 `ask` 动作；没有生命周期 |
| **ask** | Decision 的 `ask` 动作：`question / approval` 两种，内容不可变；approval 通过 `action_ref` 指向另一条 Decision 的 guarded action |
| **Reply** | `type=human.reply` 的不可变人类 Message；回答 ask 时携带匹配的 `request_id`（那条 ask Decision 的 id）。只有携带非 `later` 结构化 `option` 的 Reply 才结算 ask；`--comment` 或无 option 的回复只记为人消息 |
| **Suggestion** | 根据 Task / ask 现状动态生成的 UI 回复建议（包括 `continue:<task_ref>`），不持久化 |
| **Task** | 唯一的执行状态机：`todo / running / ready / done`；canonical `ref` 贯穿 spawn、adopt、Receipt 与 Artifact |
| **Receipt / Delivery** | 不可变的 ready 交付与外部动作事实 |
| **Work** | `Task + pending ask + live agent` 的只读投影，不是另一个持久状态机 |
| **Card** | Work / ask / Reply / Suggestion 的无状态渲染，不保存 `open / answered / closed` |
| **Policy** | 内置默认 policy + 用户可编辑的 per-space policy（自然语言） |

Card 不是新对象；Queue 也不是新对象，而是 Task 与当前 pending ask 的现算用户态视图。Assistant 拥有业务判断；service 管理调用、校验、Task、ask / Reply 授权和 Delivery，Driver 不写 Decision。

## 状态与事实

```text
Decision / Reply / Receipt / Delivery: immutable facts
Task:     todo | running | ready | done
Work:     Todo | Working（kind=build/review/verify） | Needs you | Settled
Suggestion / Card: read-only projections
```

- Assistant 分析中、排队、失败和重试属于 service 内部调用，不是 Decision phase，也不形成 Inbox Work。
- 正式 Decision 只在完整输出通过 schema 校验后写入；CLI 失败、无效输出和超时不产生 waiting Decision。
- Assistant 可以输出 Decision、提问或自然语言回复；service guard 可以为 Decision 动作写 Approval ask。headless Event 和交互式 Chat 都使用 AssistantResult 信封，service 把 `request` 写成一条带 `ask` 动作的 Decision，只有执行动作进入分发，message 只回到 Chat。
- 点击 Reply 只写人类 Message。自由文本、`--comment` 或不带 `option` 的回复不结算 ask，也不产生 Decision；只有后续 Assistant 决定投递、续接或 delivery 时才产生新 Decision。结构化地回答 question（如 `--option continue:<task_ref>`）会在同一轮结算并续接对应 Task。
- 普通 ready 验收不需要 ask，Task `ready` + Receipt 直接生成 Accept / Reply / Close Suggestions（Close 在 protocol 上的 option 是 `archive`）。
- Driver 只推进到 `ready`；Accept、Close 或明确 drop 由 service 根据 Reply 终结为 `done`，rework 通过 `start` 复用同一 Task。外部 merged / commented 等结果来自 Delivery facts。
- `failed` 不是 Task 状态。执行中断通过 Task running + stopped 事实显示 Interrupted；需要结构化选择时新增 ask。
- Pending ask 是“ask 已写入、没有携带非 `later` 结构化 `option` 的最终 Reply、未被替代、未 moot 且最新 snooze 已过期或不存在”。`later` 只暂停到 `snooze_until`，不是最终答复。
- UI 展开、收起和本地关闭只是视图状态，不是 Reply，不改变 Task 或授权事实。
- 续接写入新的不可变 Decision，引用同一 Task，可选 `supersedes_ref` 指向旧 Decision；已有 Task 的续接不得再次 `spawn_task`。
- `run.kind = build / review / verify` 只描述 Task 当前动作，不是状态或去重身份。
- 预算或依赖等待由 Task `todo` 与 hold / dependency metadata 表达，不需要 Decision `open`。
- Inbox 只从 Task 和当前 pending ask 形成活跃条目；noop、调用失败和被替代的历史只保留事实记录。

## question 的 context_ref payload 与生命周期

- **单一绑定直接续接**：bound gate 与 stale gate 面对对象上恰好一个活跃 Task 时，直接写一条 `run.task_ref` 指向该 Task 的系统 continuation Decision，不再发系统 question ask。
- **多候选提问带 payload**：`ask.kind = "question"` 且 `context_ref` 非空时，它指向不可变 fact `collie:fact:context:<id>`。payload 形状：

```json
{
  "id": "ctx_…",
  "space": "collie",
  "created_at": "2026-12-29T10:00:00Z",
  "object": { "kind": "mr", "id": "mr!93", "url": "https://example.test/mr/93" },
  "event": { "revision": { "kind": "git", "value": "head_sha_2" }, "data_ref": "/tmp/event.json" },
  "candidates": [
    {
      "task_ref": "T-1",
      "state": "ready",
      "effect": {
        "kind": "continue",
        "task_ref": "T-1",
        "from_state": "ready",
        "to_state": "running",
        "summary": "继续 T-1（ready），重新处理这个对象"
      }
    }
  ]
}
```

`object.url`、`event.revision` 与 `event.data_ref` 没有来源时为 `null`。payload 与 ask 都不保存 `options`；选项只在 render / 校验时派生：

```text
option id = "continue:<task_ref>"
independent question (no candidates, no task_ref): option id = "answer"
```

多个候选按 payload 顺序各派生一个 `continue:<task_ref>`；question 只带 `task_ref`、没有 context 候选时，从该 `task_ref` 派生一个；既无候选也无 `task_ref` 的独立 question 派生一个 `answer`，回答后只结算请求、不续接 Task。协议校验与服务使用 `protocol/invariants.mjs` 的 `questionOptionId` / `questionChoices`；Inbox 渲染端（`lib/inbox-queue.js` 及其 mod 副本）按同一规则派生，两者由测试对齐。队列投影为每条 request 附带 `candidate_states`（各候选 Task 当前状态）；render 时据此过滤已经 `done` 的候选，payload 本身仍不保存选项。

- **回答与评论分离**：只有 `option` 非空且不是 `later` 的结构化 Reply 才结算请求。`collie reply --request-id <id> --option continue:<task_ref>` 在同一轮结算、写入该 Task 的不可变 continuation Decision（`running → needs-you → running`；Task 上仍有活跃 agent 时 service 调 `switch` 替换它，否则调 `start`）并从 Inbox 移除该行；独立 question 用 `--option answer` 结算，不写 continuation Decision。`--comment` 或无 option 的回复只记人消息，请求继续 pending。`accept` 要求 `receipt_ref`；`drop` / `archive` 结算请求但不续接。
- **生命周期**：绑定的 Task 全部到 `done`，或对象（context 对象；绑定 Task 覆盖的对象；两者都没有时，提问来源 input 的对象；没有 `input_ref` 的系统 question 用 Decision occurrence 的对象）最新状态为 `closed` / `merged`（来自同对象 input 的 `state` / `merge_status`，或同对象 `merged` / `closed` Delivery），关联的 question 标为 `moot`、不再 pending；已知 Task 仍活跃时，历史关闭 Reply 不当作 Task done。moot 后的迟到回复只作历史，不续接、不执行任何动作，也不会把已经 moot 的 ask 变回已结算。

## 不变量

1. **事件不可变**：Event 只追加；外部正文不拼进提示词。
2. **判断不可变**：Decision 写入后不通过 revision 改变状态；续接创建新的 Decision。
3. **答复不可变**：Reply 通过 `request_id` 对应原 ask Decision；高风险授权要求原 Approval ask 仍 current、未替代且未 snooze，Reply 为最终 accept，并匹配原不可变 guarded action。迟到 Reply 只保留历史，不执行失效动作。
4. **一个判断者**：每 Space 一个 Assistant；没有第二个 dispatcher。
5. **一个执行状态机**：只有 Task 持有执行生命周期；Work 四态是投影。
6. **一个 Message 契约**：事件和人的消息共用 Message envelope；人的消息不伪造 Event。
7. **policy 是人的**：Assistant 只能起草，不能自改。
8. **所有外部事件过 Assistant**：外部事件统一交给 Assistant 判断。
9. **hops 熔断**：超过上限只记录来源并由 service guard 写 ask，不继续派发。
10. **无兼容分支**：不保留旧 Decision / Card 生命周期、dual-read、dual-write、迁移器或旧恢复逻辑。
