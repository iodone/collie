---
name: collie-cli
description: Operate Collie through its CLI. Use when creating, continuing, reviewing, verifying, or delivering a Task; read actual Task, Request, and Decision facts instead of guessing from chat.
---

# Collie CLI

Use `collie` to judge, create, continue, and deliver Tasks. Read current facts from the command output.

Every command answers in words for a person; add `--json` whenever you read the answer itself — the
shape under `--json` is the stable one. Name things by ref and id (Task ref, Space name, artifact
id) and pass a folder only when the command cannot infer it: you are already standing in the Task's
folder, and `collie task ready <ref>` resolves the list from the ref.

## CoordinatorResult, Decision, and Request

All Coordinator output uses one envelope with at least one non-null output:

```ts
type CoordinatorResult = {
  decision: Decision | null
  request: Request | null
  message: string | null
}
```

Use `collie coordinator commit` for this envelope. The service appends a valid Decision and / or Request directly and dispatches only Decision actions. Both headless Event and interactive Chat support `decision=null` with an independent Question Request; neither may fabricate a Decision just to ask. Natural-language `message` is Chat-only and must be null for Event.

A Decision is an immutable judgment only about dispatching or continuing work, delivery, or noop. It has no lifecycle state and never contains a Question, Approval Request, Card, Accept / Archive / drop / finalization, or other human outcome. Accept / Archive use human Reply + Task `done`; external outcomes use Delivery facts.

A Question Request is an immutable human-input fact with `kind: question`, `request_id`, `prompt`, optional `context_ref`, Task / Receipt refs, and optional `supersedes_ref`; it may exist without a Task or Decision. A service guard produces an Approval Request for an exact Decision action and links it with immutable `action_ref`.

Requests never persist reply options or Suggestions. `context_ref` points to immutable source facts used by the UI to derive choices. All Suggestions, including Accept / Reply / Archive and custom choices, exist only at render time and are not Decisions or an executable choice contract.

## Read the registry

```sh
collie roles list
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
- `--playbook` is a playbook **name** from `collie roles list`.
- `--key` makes a retry idempotent: the same key raises the ticket it already raised.
- Output JSON contains `decision_id` and `ticket_ref`.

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
collie coordinator commit --space <space> --file <path|-> [--repodir <dir>] [--turn-id <id>]
```

- `--file -` reads the CoordinatorResult envelope from stdin.
- `--repodir` is the repository directory the Task runs in; it defaults to the Space's folder.
- Reuse the same `--turn-id` when retrying.
- Continuing an existing Task always appends a new Decision and reuses its current Task ref; never revise the old Decision or create a same-ID revision.
- `supersedes_ref` is optional; continuation and `spawn_task` are mutually exclusive.
- Use `spawn_task` only for a separate goal.
- `run.kind` describes the current action: `build`, `review`, or `verify`.
- A human Reply does not itself create a Decision. Commit a continuation only after the Coordinator judges that work should continue.

## Read Task and Ticket state

```sh
collie ticket show --decision <decision_id>
collie ticket show --ticket <task_ref>
collie task list --json
collie task show <task> --json
```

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

## Reply to Requests and Tasks

Answer a Question Request with free-form text, approve an Approval Request, or snooze a Request:

```sh
collie reply --request-id <request_id> --message "<answer>" --turn-id <id>
collie reply --request-id <approval_request_id> --option accept --turn-id <id>
collie reply --request-id <request_id> --option later --snooze <timestamp> --turn-id <id>
```

An ordinary ready Task needs no Request. Accept its Receipt, archive it, or send steering directly:

```sh
collie reply --task <task_ref> --receipt <receipt_ref> --option accept --turn-id <id>
collie reply --task <task_ref> --option archive --turn-id <id>
collie reply --task <task_ref> --receipt <receipt_ref> --message "<steering>" --turn-id <id>
```

- Reply is an immutable human Message. Answering a Request uses its `request_id`; ordinary Task steering does not need one.
- Task ready + Receipt directly yields Accept / Reply / Archive render-time Suggestions. Accept and Archive require no prior Request or new Decision; service writes human Reply + Task `done`.
- Task finalization never implicitly resolves or supersedes linked Requests. Only an explicit final non-`later` Reply answers a Request, or an explicit later Request supersedes it with `supersedes_ref`. Otherwise linked Requests remain pending; Settled = Task `done` AND no current pending Request.
- Clicking Reply or a Suggestion does not inherently create a Decision. Only a subsequent Coordinator judgment to dispatch, continue, or deliver does.
- A final Reply matches `request_id` and has a non-`later` option or a substantive answer. `later` only snoozes. Inbox active items derive from Tasks and pending Requests: no final Reply, not superseded, and the current time is later than the latest `snooze_until` across all `later` Replies (immediately pending when none exists). Expiry makes the same Request pending again despite the retained later Reply.
- High-risk execution requires the Approval Request to remain current, unsuperseded, unsnoozed, and valid, plus a structured final Reply matching `request_id` and the original immutable `action_ref`. Late Replies to superseded or snoozed Requests are history only and must never execute guarded actions. UI state, Suggestions, and natural language are not authorization.
- Pending Coordinator invocations and internal failures create no Decision, Request, Inbox Work, or notification, and no pre-output pending Todo projection. A noop Decision is valid history but creates no active Work or notification. Only an actual new Task or actionable Request notifies.

## Retry an authorized delivery

```sh
collie decision deliver --decision <decision_id>
```

Use this only to retry the same authorized `emit_command`. The Approval Request must still be current, unsuperseded, unsnoozed, and valid, and the service must already have validated a structured final Reply against its `request_id` and original `action_ref`; revalidate those facts at retry time. Late Replies to superseded or snoozed Requests are history only. Retry does not rewrite the Decision, create a Request, or advance the Task.

## Publish and inspect Artifacts

```sh
collie artifact publish <folder> --title "<title>" --task <task_ref> --json
collie artifact list --json
collie artifact show <artifact_id> --json
collie artifact export <artifact_id> --out <directory> --json
```

Use the returned Artifact id as the `proof` value for `collie task ready`. The Artifact remains linked to the same Task ref.

## Return the result

- Report stdout, stderr, and the exit code accurately.
- On failure, return the original error and stop; do not claim success.
