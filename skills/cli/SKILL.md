---
name: collie-cli
description: Operate Collie through its CLI. Use when creating, continuing, reviewing, verifying, or delivering a Task; read actual Task, Request, and Decision facts instead of guessing from chat.
---

# Collie CLI

Use `collie` to judge, create, continue, and deliver Tasks. Read current facts from the command output.

Every command is two words: `collie <group> <operation> [--args…]`. The group is the thing you deal
with, the operation is what you do with it, and nothing follows the operation but its flags. The
work surface is eleven groups:

| group | operations | who reaches for it |
|---|---|---|
| `task` | add list show edit start status ready accept done rm config switch | the Coordinator creates and steers; the Driver reports and delivers |
| `ticket` | create adopt show | Coordinator |
| `decision` | commit retry deliver | Coordinator |
| `question` | answer | whoever the question is for |
| `inbox` | list | what is waiting now |
| `receipt` | list | what was delivered, and its proof |
| `artifact` | publish list show export remove | the proof a delivery carries |
| `alert` | send | anyone, for what cannot wait |
| `feedback` | send | anyone, about Collie itself |
| `secret` | ask run list set rm | anyone; a value is used by name, never seen |
| `role` | list reload | the registry playbooks and roles come from |

Answers are JSON, and `--json` is accepted everywhere without changing them. Name things by ref and
id — Task ref, Space id, artifact id — and pass a folder only when the command cannot infer it: you
are already standing in the Task's folder, and `collie task ready <ref>` resolves the list from the ref.

## CoordinatorResult, Decision, and Request

All Coordinator output uses one envelope with at least one non-null output:

```ts
type CoordinatorResult = {
  decision: Decision | null
  request: Request | null
  message: string | null
}
```

The service runs you and appends what you return: a valid Decision and / or an ask, and dispatches only Decision actions. Both headless Event and interactive Chat support `decision=null` with an independent ask; neither may fabricate an acting Decision just to ask. Natural-language `message` is Chat-only and must be null for Event. Interactive Chat does not judge: it hands the person's words to the service with `collie chat turn`, and the service runs the judge.

A Decision is an immutable judgment only about dispatching or continuing work, delivery, or noop. It has no lifecycle state and never contains a Question, Approval Request, Card, Accept / Archive / drop / finalization, or other human outcome. Accept / Archive use human Reply + Task `done`; external outcomes use Delivery facts.

A Question Request is an immutable human-input fact with `kind: question`, `request_id`, `prompt`, optional `context_ref`, Task / Receipt refs, and optional `supersedes_ref`; it may exist without a Task or Decision. A service guard produces an Approval Request for an exact Decision action and links it with immutable `action_ref`.

Requests never persist reply options or Suggestions. `context_ref` points to immutable source facts used by the UI to derive choices. All Suggestions, including Accept / Reply / Archive and custom choices, exist only at render time and are not Decisions or an executable choice contract.

## Read the registry

```sh
collie role list
```

Choose a playbook from the returned registry.

## Create a Task

```sh
collie ticket create \
  --space <space> \
  --title "<title>" \
  --brief <path|-> \
  --kind build|review|verify \
  [--repodir <dir>] \
  [--playbook <name>] \
  [--key <key>]
```

`--space` is a Space **id**, and the Space a ticket belongs to is the one the work is for — not
whatever Space happens to be at hand. `collie api GET /spaces` lists every Space Collie knows
(`id`, `name`, `folder`); several Spaces may share one folder, so pick by name and pass its id. A
ticket created under the wrong Space attaches its Task to that Space instead.

- `build`: produce or change a deliverable.
- `review`: assess quality, risks, and findings.
- `verify`: check explicit criteria and record evidence.
- `--brief -` reads stdin. Inline brief text is also accepted.
- `--repodir` is the repository directory the Task runs in (absolute, or `~/…`); it defaults to the Space's folder.
- `--playbook` is a playbook **name** from `collie role list`.
- `--key` makes a retry idempotent: the same key raises the ticket it already raised.
- Output JSON contains `decision_id` and `ticket_ref`.

`collie ticket adopt` gives an existing Task the same anchor a spawn writes, when the work is already
tracked somewhere and only needs a Decision that points at it.

## Continue an existing Task

Read `snapshot.active` in the current Case. When the input belongs to an existing target, commit a new immutable Decision referencing the same `task_ref`. Optionally set `supersedes_ref` to the prior Decision:

```json
{
  "decision": {
    "supersedes_ref": "dc_previous01",
    "why": "Continue the existing Task with the new requirement",
    "decided_by": "coordinator",
    "decided_at": "2026-11-24T00:00:00Z",
    "actions": [],
    "run": { "kind": "verify", "task_ref": "COLL-42" }
  },
  "request": null,
  "message": null
}
```

```sh
collie chat turn --space <space> (--message <words> | --file <path|->) [--repodir <dir>] [--turn-id <id>]
```

- This carries what the person said. The service judges it; you do not.
- `--file -` reads the words from stdin.
- `--repodir` is the repository directory the Task runs in; it defaults to the Space's folder.
- Reuse the same `--turn-id` when retrying.
- Continuing an existing Task always appends a new Decision and reuses its current Task ref; never revise the old Decision or create a same-ID revision.
- `supersedes_ref` is optional; continuation and `spawn_task` are mutually exclusive.
- Use `spawn_task` only for a separate goal.
- `run.kind` describes the current action: `build`, `review`, or `verify`.
- A human Reply does not itself create a Decision. Commit a continuation only after the Coordinator judges that work should continue.

## Read what is there

```sh
collie ticket show --decision <decision_id>
collie ticket show --ticket <task_ref>
collie task list --json
collie task show <task> --json
collie inbox list
collie receipt list [--task <task_ref>]
```

`collie inbox list` is what is waiting now: the Tasks, the Decisions that still mean something, the
Questions, the Receipts. `collie receipt list` is the deliveries themselves, each with the proof it
carries. Read both instead of guessing from chat.

## Work on a Task

| Command | Use |
|---|---|
| `collie task add <title> [--prompt <brief>] [--prompt-file <path>] [--space <space>]` | Create a `todo` Task. Execution options: `--agent`, `--model`, `--effort`, `--fast`, `--perm`, `--set KEY=VALUE`, `--base`, `--branch`, `--here` / `--worktree`, `--at` / `--in`, `--depends-on`, `--start-notes`, `--finish-notes`. There is no object flag: which object a Task is about is recorded by the service when a Decision spawns it (`spawn.object`, or the Message's own object) or when `collie ticket adopt` binds one. |
| `collie task list --json [--all] [--slim] [--archived] [--folder <path>]` | List Tasks. There is no state or object filter: read `state` from the JSON and keep what is still active. |
| `collie task show <task> --json [--evidence]` | Read one Task; `--evidence` adds what its Accept card shows. |
| `collie task edit <task> [--title <title>] [--prompt <brief>]` | Edit Task fields; Coordinator controls execution options. |
| `collie task start <task>` | Start or resume the same Task, including rework. |
| `collie task status <task> "<progress>" [--done 40] [--left 10m]` | Record progress while `running`. |
| `collie task ready <task> --summary "<result>" --details "<details>" --proof "<artifact>"` | Deliver the current round with summary, details, and proof. The delivery is refused when this task has no proof artifact, or when the proof is a custom panel the person cannot open on their phone. The Accept card shows the commits and changed files the task produced; the anchors the brief names under `## Proof` are what the person checks them against. |
| `collie task accept <task>` | Accept a ready delivery: `ready → done`. |
| `collie task done <task>` | Finish a Task that should not continue. |

Use the canonical Task ref, such as `COLL-42`, throughout the Task, Decision, Receipt, and Proof.

A `spawn_task` about an object an active Task already covers is not created: the service answers
with a Question Request naming the candidates. Declare the object in `spawn.object` (or let the
Message's own object stand) and let the service decide.

Drivers record `status` and finish each round at `ready`. Every ready round adds its own Receipt; earlier rounds remain available in Receipts and the Detail delivery history.

## Answer a Question or a Task

Answer a Question Request with free-form text, approve an Approval Request, or snooze a Request:

```sh
collie question answer --request-id <request_id> --message "<answer>" --turn-id <id>
collie question answer --request-id <approval_request_id> --option accept --turn-id <id>
collie question answer --request-id <request_id> --option later --snooze <timestamp> --turn-id <id>
```

An ordinary ready Task needs no Request. Accept its Receipt, archive it, or send steering directly:

```sh
collie question answer --task <task_ref> --receipt <receipt_ref> --option accept --turn-id <id>
collie question answer --task <task_ref> --option archive --turn-id <id>
collie question answer --task <task_ref> --receipt <receipt_ref> --message "<steering>" --turn-id <id>
```

- An answer is an immutable human Message. Answering a Request uses its `request_id`; ordinary Task steering does not need one.
- Task ready + Receipt directly yields Accept / Reply / Archive render-time Suggestions. Accept and Archive require no prior Request or new Decision; service writes human Reply + Task `done`.
- Task finalization never implicitly resolves or supersedes linked Requests. Only an explicit final non-`later` answer resolves a Request, or an explicit later Request supersedes it with `supersedes_ref`. Otherwise linked Requests remain pending; Settled = Task `done` AND no current pending Request.
- Clicking Reply or a Suggestion does not inherently create a Decision. Only a subsequent Coordinator judgment to dispatch, continue, or deliver does.
- A final answer matches `request_id` and has a non-`later` option or a substantive text. `later` only snoozes. Inbox active items derive from Tasks and pending Requests: no final answer, not superseded, and the current time is later than the latest `snooze_until` across all `later` answers (immediately pending when none exists). Expiry makes the same Request pending again despite the retained later answer.
- High-risk execution requires the Approval Request to remain current, unsuperseded, unsnoozed, and valid, plus a structured final answer matching `request_id` and the original immutable `action_ref`. Late answers to superseded or snoozed Requests are history only and must never execute guarded actions. UI state, Suggestions, and natural language are not authorization.
- Pending Coordinator invocations and internal failures create no Decision, Request, Inbox Work, or notification, and no pre-output pending Todo projection. A noop Decision is valid history but creates no active Work or notification. Only an actual new Task or actionable Request notifies.

## Retry an authorized delivery

```sh
collie decision deliver --decision <decision_id>
```

Use this only to retry the same authorized `emit_command`. The Approval Request must still be current, unsuperseded, unsnoozed, and valid, and the service must already have validated a structured final answer against its `request_id` and original `action_ref`; revalidate those facts at retry time. Late answers to superseded or snoozed Requests are history only. Retry does not rewrite the Decision, create a Request, or advance the Task.

`collie decision retry --message <message_id>` asks the Coordinator to judge a message again; it is
not a delivery retry.

## Publish and inspect Artifacts

```sh
collie artifact publish <folder> --title "<title>" --task <task_ref> --json
collie artifact list --json
collie artifact show <artifact_id> --json
collie artifact remove <artifact_id>
```

Use the returned Artifact id as the `proof` value for `collie task ready`. The Artifact remains linked to the same Task ref.

## Say what cannot wait, and report a problem

```sh
collie alert send "<what, a few words>" --body "<why>" [--task <task_ref>]
collie feedback send "<one line>" --details "<goal, what was tried, what went wrong, expected, suggested fix>"
```

An alert reaches the person at once — a toast and a sound — so it is for what truly cannot wait; a
question waits in the chat instead. Feedback is about Collie itself, not the task's own code: it
returns at once and the Coordinator offers the person to file it. Carry on either way, and put no
secrets, private paths or whole logs in either.

## Secrets

```sh
collie secret ask NAME --why "…"
collie secret run NAME -- <command>
collie secret list
```

A secret is used by name and never seen: `ask` ends your turn while the person answers, `run` runs
a command with the value in its environment.

## Return the result

- Report stdout, stderr, and the exit code accurately.
- On failure, return the original error and stop; do not claim success.
