---
name: collie-cli
description: Operate Collie through its CLI. Use when creating, continuing, reviewing, verifying, or delivering a Task; read actual Task and Decision state instead of guessing from chat.
---

# Collie CLI

Use `collie` to judge, create, continue, and deliver Tasks. Read current state from the command output.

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
  [--project <project>] \
  [--playbook <name>]
```

- `build`: produce or change a deliverable.
- `review`: assess quality, risks, and findings.
- `verify`: check explicit criteria and record evidence.
- `--brief -` reads stdin. Inline brief text is also accepted.
- Output JSON contains `decision_id` and `ticket_ref`.

## Continue an existing Task

Read `snapshot.active` in the current Case. When the input belongs to an existing target, put its `decision_id` in `decision_ref` and commit a new Decision:

```json
{
  "decision_ref": "dc_existing01",
  "state": "open",
  "why": "Continue the existing Task with the new requirement",
  "actions": [],
  "run": { "kind": "verify" }
}
```

```sh
collie decision commit --space <space> --file <path|-> [--project <project>] [--turn-id <id>]
```

- `--file -` reads the Decision JSON from stdin.
- Reuse the same `--turn-id` when retrying.
- Continuing an existing Task uses its current Task ref; use `spawn_task` only for a separate goal.
- `run.kind` describes the current action: `build`, `review`, or `verify`.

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
| `collie task add <title> [--prompt <brief>]` | Create a `todo` Task. |
| `collie task list --json` | List Tasks. |
| `collie task show <task> --json` | Read one Task. |
| `collie task edit <task> [--title <title>] [--prompt <brief>]` | Edit Task fields; Coordinator controls execution options. |
| `collie task start <task>` | Start or resume the same Task, including rework. |
| `collie task status <task> "<progress>" [--done 40] [--left 10m]` | Record progress while `running`. |
| `collie task ready <task> --summary "<result>" --details "<details>" --proof "<artifact>"` | Deliver the current round with summary, details, and proof. |
| `collie task accept <task>` | Accept a ready delivery: `ready → done`. |
| `collie task done <task>` | Finish a Task that should not continue. |

Use the canonical Task ref, such as `COLL-42`, throughout the Task, Decision, Receipt, and Proof.

Drivers record `status` and finish each round at `ready`. Every ready round adds its own Receipt; earlier rounds remain available in Receipts and the Detail delivery history.

## Operate a Todo

```sh
collie decision run --decision <decision_id>
collie decision archive --decision <decision_id>
```

- Run now starts the current Task immediately.
- Archive finishes the current Task and settles its Decision as `archived`.

## Retry an authorized delivery

```sh
collie decision deliver --decision <decision_id>
```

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
