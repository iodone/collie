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
- 「工作区」按 Space / Project 展示分层设置（见 §5）；定义文件本身没有 Builtin / User / Project 三层目录。

---

## 2. 配置路径

```text
System roles
  ~/.config/herdr-core/templates/coordinator.md
  ~/.config/herdr-core/templates/driver.md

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
  "everywhere": { "tasks": { "max_running": 3 }, "roles": { "reviewer": { "model": "sonnet" } } },
  "machines": { "local": { "tasks": { "worktrees": false } } },
  "spaces": {
    "collie": {
      "tasks": { "base": "release" },
      "roles": { "driver": { "agent": "codex" } },
      "projects": { "web": { "tasks": { "max_running": 5 } } }
    }
  }
}
```

- 层序（由宽到窄）：`everywhere` → `machines[here]` → `spaces[spaceId]` → `spaces[spaceId].projects[projectId]`。
- **只按 id 精确匹配，没有 folder 回落**：同一个 folder 上的两个 Space 各取各的值。
- Task-store 设置（`max_running`、`worktrees`、`base`、`branch`、`archive_after`、`start_notes`、`finish_notes`）走全部四层。
- 协作设置（`roles.<role>`）止于 Space 层：Project 是执行域，不决定谁来跑。
- Coordinator runner 写在 `coordinator.json` 的 `everywhere.coordinator` 与 `spaces[space].coordinator`。
- `base` 和 `branch` 在**新建 Task 时**生效；运行中的 Task 保留创建时的快照。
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

「工作区」是 Space 列表 + 详情：

```text
Space    [ Collie ▾ ]
Project  [ No Project | web | api ]

Task store
  Tasks at once        [ This Project ]  [ Inherit | Override ]   5
  Base branch          [ This Space ]    [ Inherit | Override ]   release
  ...
Collaboration
  Coordinator model    [ This Space ]    [ Inherit | Override ]
  driver tool          [ This Space ]    [ Inherit | Override ]
  Policy file          Read-only
```

- 每个字段显示**生效值**和**来源**：`Default` / `Everywhere` / `This machine` / `This Space` / `This Project`。
- 每个字段是三态：`Inherit`（本层没有键）、`Override`（本层有键）。切回 `Inherit` 会**删除**本层的键，字段重新继承；清空输入框同样是删除键。
- Space 命名了 Project 时出现 Project 选择器：选中 Project 后，task-store 字段写进 `spaces[space].projects[project]`；role runner 和 Coordinator runner 始终写 Space 层。
- `base` / `branch` 的说明写明**仅对新建 Task 生效**：运行中的 Task 保留创建时的快照。
- 远端机器上的 Space，以及被窗口推送过来的副本，在本页**只读**：设置文件属于那台机器，去它的窗口改。
- per-Space policy 文件只读展示。

写入走 service 路由 `GET /settings/workspace` 与 `POST /settings/workspace/write`（`collie settings workspace` / `collie settings workspace write`）；页面不直接读写 `settings.json` / `coordinator.json`，也不自己解析层序：生效值、来源、可编辑层和可选的 Project 列表都由 service 返回。

---

## 6. Frontmatter

Role 和 Playbook 使用同一套 skill 风格字段：

```yaml
---
name: reviewer
description: 判断一个已完成的 diff 该不该这样写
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
  Workspace 页面：Space / Project 选择、来源标签、Inherit / Override

lib/definition-files.js
  配置文件路径、ID 安全校验、新文件模板

lib/inbox-settings.js
  mergeCoordinator(value, patch, space) / mergeRole(value, role, patch, space)
  按层写入；清空即删键

service/settings.ts
  唯一解析器：层序、精确 id 匹配、默认值、provenance、写入与删键

service/answer-server.ts
  POST /v1/collaboration/reload
  GET /settings/workspace, POST /settings/workspace/write

bin/collie
  roles reload
  settings workspace / settings workspace write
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
| per-Space policy | `policy/<space>.md` | 只读展示 |

Runner 配置（CLI、model、effort）在 Coordinator / Driver 和每个 User Role 的 Runner 区配置，统一写入 `~/.config/collie/settings.json` 的分层 `roles.<role>`，不写进 role 文件。「协作模式」的 Runner 区写 `everywhere.roles.<role>`；工作区页面写 `spaces[space].roles.<role>`。

运行时消费：service 用唯一解析器按 space / project 解析一次，把 task-store 键作为显式参数（`--task-store`）传给 Task 适配器，把 Driver 的 `agent/model/effort` 作为 `collie task add --agent/--model/--effort` 传入；所有局部 role（包括 Reviewer / Verifier）的 runner 都写进 task brief 的 Role catalog，由 driver 按 playbook 启动 role agent 时使用，不进入 Task 命令或 Task 字段。适配器不再自己解析这些键。配置按 spawn 读取，不需要重启 service。

已配置的 Runner 或显式 restart `--argv` 优先。系统模板中的 `command: claude` 只是缺省与恢复 fallback，不覆盖已配置 runner；`collie coordinator restart` 会读取 Coordinator 模板的 `command` 来重建命令，因此该字段是运行时契约，不能当作无用 frontmatter 删除。
