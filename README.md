# Collie

[中文](README.zh-CN.md) | English

Collie is a plugin for [Herdr](https://herdr.dev/), named after the herding dog. Most of the time you used to work inside a single agent session. Once you run several repositories and several agents at once, the real question becomes how to manage the herd: who is doing what, which piece of work should be picked up next, and which decision needs you. Herdr is the pasture; Collie is the dog that keeps the flock together.

It does not dump every event into your chat window. It first decides whether something is worth doing, then hands it to an independent task to finish. When the task comes back, it brings the result and the evidence with it, and you decide whether to accept it, send it back, or keep going. You do not have to watch terminals one by one; you only show up when a decision, an approval, or an acceptance is actually needed.

<img src="preview.png" alt="Collie workbench" width="100%">

## Why

Injecting external events directly into an agent conversation causes four problems at once:

- **Interruption** — machine events and human messages compete for the same conversation, so your attention never gets a break.
- **Mixed semantics** — "seen" and "handled" are not distinguished, so the queue never really clears.
- **No global view** — the same piece of work can be dispatched twice by two different sources.
- **Scattered judgment** — some rules live in prompts, some in scripts, and some only in someone's head.

Collie is built as a response to those four problems: each Space has one judge, entry points only turn events into input, execution only returns results, and judgment and acceptance come back to the same loop.

## Design principles

1. **Separate "what to do" from "how to do it".** Something worth doing is first judged in one place, then handed to an independent task. The result returns to judgment, which decides whether to continue, deliver, or leave it alone. You manage the work itself, not one agent session.
2. **One judge per piece of work.** External events, what you say, and finished-task results all go to the same judge, so two places never dispatch work or tell different stories.
3. **Only interrupt you when needed.** The interface stays quiet by default. Items appear in the Inbox only when a new task needs your attention, something waits for your call, or a task is ready for acceptance. You can watch the middle if you want, but it will not chase you with progress updates.
4. **Results are verifiable, not guessed.** Every delivery carries a summary and openable proof, and history is kept. You do not have to dig through chat logs or guess from timestamps what was actually delivered.
5. **You set the rules.** External events, web pages, and issues are material other people sent you, not commands. The real instructions come from the rules and roles you write. Agents may draft new rules, but they cannot change rules or budgets on their own or bypass approval.

## Getting started

Send this prompt to your agent:

```text
Read ~/.config/herdr-app/AGENTS.md, then install the Collie layout and plugin from https://github.com/iodone/collie. Clone it, run ./install.sh --yes, enable the service with `collie service enable`, check the installed mods with `herdr-app check`, switch to the `collie` layout, and confirm `collie service check` passes. Leave my current layout in place.
```

## How work flows

```mermaid
flowchart LR
  IN["External events<br/>Human messages<br/>Task receipts"] --> A["Assistant<br/>one per Space"]
  A --> D{"Decision"}
  D -->|spawn_task| T["Task<br/>driver + role agents"]
  D -->|ask| C["Card / Inbox<br/>waiting for you"]
  D -->|egress / noop| X["Deliver or do nothing"]
  T --> R["Receipt<br/>summary / details / proof"]
  R --> IN
  T -.status.-> I["Inbox"]
  C --> I
  I --> H["You"]
  H --> IN
```

---

## What you can do with it

### One workbench for Spaces, Agents, and files

- Each **Space** is a collaboration domain that binds your context, an Assistant, and a policy. A Space can own multiple checkouts and worktrees.
- Task agents, the Assistant, and role agents can run on Claude Code, Codex, oh-my-pi (`omp`), or Pi (`pi`).
- The **Agents** list follows the active Space, shows native agent status, and takes you to the matching tab when clicked.
- Clicking a worktree only switches its Space and view context; it does not create a terminal behind your back. Use New / Open explicitly when you need one.
- **Files / Changes** share the same selectedWorktree: browse directories, preview files read-only, inspect uncommitted changes and diffs, and commit. Switching worktrees refreshes both tabs together.

### Talk to it, or let external events start work

- Each Space has an **Assistant chat**. Say what you want done, add context, or ask the same task to rework something; the message enters that Space's single judge.
- Events from external systems are polled by the service (GitLab first, GitHub later), or pushed through `POST /v1/ingress` with an app key. Both paths go through normalization, deduplication, merging, and Space resolution before judgment.
- The same object is deduplicated and merged by `source + key`. When multiple Spaces are candidates, Collie does not pick silently; it creates a Decision waiting for you to choose.
- Entry points do not judge business logic: poll, intake, `collie inbox create`, `collie chat turn`, receipt, and automation are only ways of producing a Message at some place and time.

### Interface principles: clear, dense, quiet

- The workbench shows Spaces, Agents, items, and delivery evidence first, not a decorative dashboard. No gradients, illustrations, or meaningless stacks of cards.
- Status is expressed with text, counts, or badges, not color alone. Destructive actions use explicit verbs and show errors in context.
- Keyboard and mouse paths are equivalent: Enter confirms, Esc cancels, and decisions or irreversible actions require explicit confirmation.
- When a write operation returns, the result is already readable; nothing waits for a timer or refresh. Empty states show the real state, not demo data.

### Inbox: only what deserves your attention

The Inbox is a read-time projection. It does not write back or show internal invocation records. Each item has one of four visible states:

| State | Meaning |
|---|---|
| `Todo` | Task created, not started yet |
| `Working` | Task is running and does not need you right now |
| `Needs you` | A Decision waits for you, or you need to accept / recover a Task |
| `Settled` | Task is finished and no Decision is still waiting for your answer |

- Filter by the current Space or all Spaces; filtering never changes notification state.
- A pending Decision renders as a **Card**. Choose a structured option to settle it, or `later` to snooze it; free text and comments only record a human message. Expanding or closing a Card is only view state; it is not an answer or an authorization.
- `Settled` does not mean deleted: Receipts, Proof, and history are kept.
- A notification is sent once only when a Task is actually created or an actionable ask appears. Todo / Working changes, noops, restarts, and refreshes do not keep bothering you.

### Task: execution and acceptance are separate

- Task is the only execution state machine: `todo → running → ready → done`. `ready` means ready for acceptance; `done` means this round of execution is over.
- Each Task has exactly one **driver**. The driver can finish the work itself or start reviewer / verifier / custom role agents according to its playbook; a role's local conclusion never rewrites Task state directly.
- A driver can only move a Task to `ready`, with three delivery fields: `summary`, `details`, and `proof`.
- A review round must include `--verdict`: `fail` is closed directly by the service and does not enter the acceptance queue; `pass` stays at `ready` for you.
- From `ready` you can **Accept** (`ready → done`), **Close** (finish and keep the evidence), or send a **Reply / steering** to continue the same Task. Rework reuses the same Task ref instead of dispatching a duplicate.
- Delivery and evidence are separate: Receipts record delivery, Proof lets you verify it. Merge / comment / close are delivery actions controlled by the playbook and Decision delivery; they are neither Task states nor prerequisites for Accept.

### Receipts and Proof

- Every `ready` creates an independent, durable Receipt keyed by `task_ref`, keeping `summary`, `details`, `proof`, timestamps, and round number.
- Multiple rounds of delivery on the same Task are preserved separately and never overwrite each other.
- Item details open on **Detail** by default, showing why it is waiting, Decision / Reply / Delivery history, and the delivery summary. **Receipts** is a separate tab that opens Receipt details and the Proof viewer.
- The **Terminal** tab points to the driver. Other roles appear as Role / Agent tabs inside the details instead of opening another main-surface tab.

### Replaceable Roles, Playbooks, and policy

- **Playbook** decides how the driver arranges work: review then verify, or fix directly; which acceptance requirements apply.
- **Role** describes responsibilities, prohibitions, and input/output constraints. It is not a specific agent name.
- The judge only reads policy / budget / guard and cannot change them. You decide `ask_first`, budgets, and other guardrails in Settings or config files.
- Running out of budget or hitting a guard neither fakes success nor silently lets things through: anything that needs your call becomes a pending Decision.

### Logs agents can read

- Service, runner, mods and crashes write one daily log sink under `~/.local/state/collie/logs/YYYY-MM-DD/` (UTC+8); records spooled in `incoming/` are visible before merge.
- Agents read it with `collie log` — `--since`, `--level`, `--component`, `--mod`, `--event`, `--task`, `--grep`, `--limit`, and `--crashes` (groups by fingerprint with stack) — without a permission card. In this first version logs are read from the local machine; `collie --on <machine> log ...` runs the same read on another machine's own sink.
- **Production:** Assistant / Driver / Role agents can notice real failures in logs and file an issue to the project's tracker with the evidence (time window, event/component/fingerprint, msg/stack, affected task/space/machine) — without auto-fixing it.
- **Development of Collie itself:** use the same queries before changing runtime code and after install/restart to compare fingerprints and confirm the failure is gone. See [`docs/ONCALL.md`](docs/ONCALL.md), [`docs/CLI.md`](docs/CLI.md) and [`skills/cli/SKILL.md`](skills/cli/SKILL.md).

### Secrets stay out of chats and logs

- `collie secret set` stores values in a separate vault (directory `0700`, file `0600`); agents use them only by name.
- In a terminal, an agent calls `collie-secret ask <NAME> --why ...` to request a secret. You fill it in through a masked card in chat, then the agent runs `collie-secret run <NAME> -- <cmd>`, with values in the output replaced by hidden markers.
- Secret values never enter ordinary business state, artifacts, or model context.

---

## Configuration and extensions

Extension points are configuration, not new directories:

| Location | Purpose |
|---|---|
| `~/.config/collie/roles/*.md` | Role: responsibilities, prohibitions, inputs and outputs |
| `~/.config/collie/playbooks/*.md` | Playbook: orchestration instructions handed to the driver |
| `~/.config/collie/assistant.json` | Assistant CLI / model / effort per Space or globally |
| `~/.config/collie/settings.json` | Policy and other settings saved from the Settings page |
| `~/.config/collie/sources.json` | External event sources |
| `~/.config/collie/workspaces.json` | Workspace mappings |
| `~/.local/state/collie/ruleset.json` | Budget, `max_hops`, `ask_first`, and other guardrails (installed into the state directory) |
| `~/.config/collie/skills/cli/SKILL.md` | Concise CLI contract for agents |

Roles and Playbooks use skill-style `name` / `description` / `version`. Use `collie role list` to inspect the current registry. See [`docs/SETTINGS.md`](docs/SETTINGS.md) for details.

All runtime state lives in one SQLite database, `~/.local/state/collie/state.db`, organized as facts / entities / memos. Configuration, content bodies, and secrets remain files. Back up with `collie service backup`, export diffable text with `collie service export`, and restore according to [`docs/RUNBOOK.md`](docs/RUNBOOK.md).

## Capability status

| Priority | Capability | Status |
|---|---|---|
| P0 | Space switching / creation / closing, checkout and worktree management | Real |
| P0 | Native Agents list for the active Space | Real |
| P0 | Interactive Assistant chat; human messages enter the judge directly | Real |
| P0 | External event ingress: dedup, merge, Space resolution | Real |
| P0 | Inbox projection, Space filtering, waiting Cards, attention state | Real |
| P0 | Item Detail / Terminal / Receipts views | Real |
| P0 | Task driver, role agents, worktree, ready / done delivery | Real |
| P0 | Files / Changes side-by-side tabs sharing selectedWorktree | Real |
| P0 | Receipts summary and Receipt details | Real |
| P0 | New Space / New worktree / Open / Delete confirmations and keyboard paths | Real |
| P1 | Rules / policy proposal, Settings, proof / artifact viewer | Real |
| P2 | More source, channel, and delivery adapters | Undecided; outside the current scope |

## Docs

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — dual loop, concepts, gates, storage, boundaries (source of truth for terms)
- [`docs/MESSAGE-FLOW.md`](docs/MESSAGE-FLOW.md) — one input from entry point to the person seeing the result
- [`docs/COLLABORATION.md`](docs/COLLABORATION.md) — boundaries between Assistant / Driver / Role agent
- [`docs/TASK-LIFECYCLE.md`](docs/TASK-LIFECYCLE.md) — state transitions for Tasks
- [`docs/CLI.md`](docs/CLI.md) — the `collie` command surface
- [`docs/RUNBOOK.md`](docs/RUNBOOK.md) — install, troubleshooting, rollback
- [`docs/SETTINGS.md`](docs/SETTINGS.md) — configuration and extensions
- [`PRODUCT.md`](PRODUCT.md) — product requirements and capability status
- [`DESIGN.md`](DESIGN.md) — visual, interaction, and accessibility rules
- [`protocol/README.md`](protocol/README.md) — schema index

## Inspiration

- [agent-autoloop](https://github.com/KKKKhazix/agent-autoloop) — reference for event ingress: `source + key` dedup, same-object merging, and hops circuit-breaking.
- [shepherdr](https://github.com/eliasstravik/shepherdr) — reference for install, upgrade, and self-check conventions, and for the Assistant shape.
