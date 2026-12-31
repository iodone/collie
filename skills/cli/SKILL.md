---
name: collie-cli
description: Operate Collie through its CLI. Use when creating, continuing, reviewing, verifying, or delivering a Task; read actual Task, Decision and Reply facts instead of guessing from chat.
---

# Collie CLI

Use `collie` to judge, create, continue, and deliver Tasks. Read current facts from the command output.

The rest of this file is the contract, in sections: read the ones you need in full, not just this top — `grep -n '^## '` on this file lists them.

Every command is two words: `collie <group> <operation> [--args…]`. The group is the thing you deal
with, the operation is what you do with it, and nothing follows the operation but its flags. The
work surface is twelve groups:

| group | operations | who reaches for it |
|---|---|---|
| `task` | add list show edit start status ready accept done rm config switch | the Assistant creates and steers; the Driver reports and delivers |
| `item` | create adopt show | Assistant |
| `decision` | commit retry deliver | Assistant |
| `question` | answer | whoever the question is for |
| `inbox` | list | what is waiting now |
| `receipt` | list | what was delivered, and its proof |
| `artifact` | publish list show export remove | the proof a delivery carries |
| `alert` | send | anyone, for what cannot wait |
| `feedback` | send | anyone, about Collie itself |
| `secret` | ask run list set rm | anyone; a value is used by name, never seen |
| `role` | list reload | the registry playbooks and roles come from |
| `log` | read flags / write | anyone observing Collie's runtime; read logs for debugging and verification |

Answers are JSON, and `--json` is accepted everywhere without changing them. Name things by ref and
id — Task ref, Space id, artifact id — and pass a folder only when the command cannot infer it: you
are already standing in the Task's folder, and `collie task ready <ref>` resolves the list from the ref.

## Reading, and what not to reach for

The Assistant reads facts with `collie` and returns an envelope; it never runs a command that changes
state — the service dispatches what it returns. Read `collie task show`, `collie task list`,
`collie inbox list`, `collie receipt list` and `collie role list` instead of guessing from chat.

Never read Collie's state directory, its database or its installed source, and never poll for a
result: hand the envelope over and the turn ends.

## AssistantResult, Decision, and ask

All Assistant output uses one envelope with at least one non-null output:

```ts
type AssistantResult = {
  decision: Decision | null
  // A Decision whose single action is an ask; its id is the request_id.
  request: AskDecision | null
  message: string | null
}
```

The service runs you and appends what you return: a valid Decision and / or an ask, and dispatches only Decision actions. An event always starts a new round — `spawn_task` with an empty `run.task_ref`; continuing a Task is for a person naming it, and an event that continues one is refused. Both headless Event and interactive Chat support `decision=null` with an independent ask; neither may fabricate an acting Decision just to ask. Natural-language `message` is Chat-only and must be null for Event. Interactive Chat does not judge: it hands the person's words to the service with `collie chat turn`, and the service runs the judge.

A Decision is an immutable judgment about dispatching or continuing work, delivery, noop — or asking the person: an ask Decision carries exactly one `ask` action and is what the envelope's `request` field holds. A Decision has no lifecycle state and never contains a Card, Accept / Close / drop / finalization, or other human outcome. Accept / Close use human Reply + Task `done`; external outcomes use Delivery facts.

An ask Decision's `ask` carries `kind: question | approval`, `prompt`, optional `context_ref`, Task / Receipt refs and `action_ref`; a question ask may exist without a Task. A service guard appends an approval ask Decision for an exact Decision action and links it with immutable `action_ref`.

When an object already has exactly one active Task, the bound and stale gates write a system continuation Decision for that Task instead of asking a question. Multi-candidate questions carry a non-empty `context_ref` pointing to an immutable context fact (`collie:fact:context:<id>`): its payload holds the object (`kind` / `id` / `url`), event `revision` and `data_ref`, and each candidate Task's `task_ref`, `state` and continuation `effect`.

An ask never persists reply options or Suggestions. Options are derived at render / validation time from the context payload as `continue:<task_ref>` (`questionOptionId` / `questionChoices`), and an independent question with no candidates and no `task_ref` derives `answer`. All Suggestions, including Accept / Reply / Close and custom choices, exist only at render time and are not Decisions or an executable choice contract.

## Read the registry

```sh
collie role list
```

Choose a playbook from the returned registry.

## Create a Task

```sh
collie inbox create \
  --space <space> \
  --title "<title>" \
  --brief <path|-> \
  --kind build|review|verify \
  [--repodir <dir>] \
  [--playbook <name>] \
  [--key <key>]
```

`--space` is a Space **id**, and the Space a item belongs to is the one the work is for — not
whatever Space happens to be at hand. `collie api GET /spaces` lists every Space Collie knows
(`id`, `name`, `folder`); several Spaces may share one folder, so pick by name and pass its id. A
item created under the wrong Space attaches its Task to that Space instead.

- `build`: produce or change a deliverable.
- `review`: assess quality, risks, and findings.
- `verify`: check explicit criteria and record evidence.
- `--brief -` reads stdin. Inline brief text is also accepted.
- `--repodir` is the repository directory the Task runs in (absolute, or `~/…`); it defaults to the Space's folder.
- `--playbook` is a playbook **name** from `collie role list`.
- `--key` makes a retry idempotent: the same key raises the item it already raised.
- Output JSON contains `decision_id` and `item_ref`.
- The command returns as soon as the Task is created and started; it does not wait for the Task to deliver. The Task's later delivery arrives as a Receipt through the task lifecycle — do not wrap `inbox create` in a short client timeout or poll for the Task.

`collie inbox adopt` gives an existing Task the same anchor a spawn writes, when the work is already
tracked somewhere and only needs a Decision that points at it.

## Continue an existing Task

Read `snapshot.active` in the current Case. When the input belongs to an existing target, commit a new immutable Decision referencing the same `task_ref`. Optionally set `supersedes_ref` to the prior Decision:

```json
{
  "decision": {
    "supersedes_ref": "dc_previous01",
    "why": "Continue the existing Task with the new requirement",
    "decided_by": "assistant",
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
- A human Reply does not itself create a Decision. Commit a continuation only after the Assistant judges that work should continue.

## Read what is there

```sh
collie inbox show --decision <decision_id>
collie inbox show --item <task_ref>
collie task list --json
collie task show <task> --json
collie inbox list
collie receipt list [--task <task_ref>]
```

`collie inbox list` is what is waiting now: the Tasks, the Decisions that still mean something, the
Questions, the Receipts. `collie receipt list` is the deliveries themselves, each with the proof it
carries. Read both instead of guessing from chat.

## Observe Collie's logs

`collie log` reads this machine's unified log sink (service, runner, mods, crashes; UTC+8 day files,
including records spooled in `incoming/` while the service was down). It is allowed without a
permission card — use it instead of opening Collie's state directory.

```sh
collie log --since 15m --pretty
collie log --since 15m --component mod:collie-chat --level error,warn --limit 50 --pretty
collie log --since 2h --mod collie-chat --task COLL-42 --json
collie log --since 24h --crashes --limit 10 --json
collie log --since 1h --grep "timeout" --pretty
```

- `--since <window|time>` limits the time; without it all retained logs are read.
- Filters combine: `--level error,warn`, `--source`, `--component`, `--mod`, `--event`, `--task`,
  `--space`, `--machine`, `--turn`, `--decision`, `--receipt`, `--grep` (case-insensitive substring
  over the whole record).
- `--limit N` keeps the newest N records (or the top N groups with `--crashes`). Use it so you never
  stream a whole log into context.
- `--crashes` groups errors/crashes by fingerprint and includes their `stack`; `--pretty` prints the
  stack's first lines. `--json` is for structured checks, `--pretty` for a quick read.
- `collie log write` is for Collie's own code, mods and scripts — not your regular reading path.
- Logs are local to the machine the command runs on in this first version; never paste whole logs,
  secrets or private paths into chat, an issue, or a commit.

Two working states:

- **Production (Collie running for a project):** use logs to notice real problems — a repeated crash
  fingerprint, a mod guard error, a failed tick, a Task stuck on a recurring failure. When it is a
  concrete issue, you may file an issue to the project's tracker (time window, event / component /
  fingerprint, msg / stack, affected task / space / machine, expected vs actual). Do not fix it
  unless a Task asks; do not restart or stop the service just to hide the symptom. A defect in
  Collie itself can also be reported with `collie feedback send`.
- **Development (working on Collie itself):** before changing runtime code, read the current error
  window; after install / restart, run the same query and compare fingerprints to confirm the
  failure is gone and no new error/crash appeared.

## Work on a Task

| Command | Use |
|---|---|
| `collie task add <title> [--prompt <brief>] [--prompt-file <path>] [--space <space>]` | Create a `todo` Task. Execution options: `--agent`, `--model`, `--effort`, `--fast`, `--perm`, `--set KEY=VALUE`, `--base`, `--branch`, `--here` / `--worktree`, `--at` / `--in`, `--depends-on`, `--start-notes`, `--finish-notes`. There is no object flag: which object a Task is about is recorded by the service when a Decision spawns it (`spawn.object`, or the Message's own object) or when `collie inbox adopt` binds one. |
| `collie task list --json [--all] [--slim] [--archived] [--folder <path>]` | List Tasks. There is no state or object filter: read `state` from the JSON and keep what is still active. |
| `collie task show <task> --json [--evidence]` | Read one Task; `--evidence` adds what its Accept card shows. |
| `collie task edit <task> [--title <title>] [--prompt <brief>]` | Edit Task fields; Assistant controls execution options. |
| `collie task start <task>` | Start or resume the same Task, including rework. |
| `collie task status <task> "<progress>" [--done 40] [--left 10m]` | Record progress while `running`. |
| `collie task ready <task> --summary "<result>" --details "<details>" --proof "<artifact>" [--verdict pass\|fail]` | Deliver the current round with summary, details, and proof. A review states its own verdict: a `fail` is closed by the service right after the receipt and waits for no one; a `pass` stays `ready`. The delivery is refused when this task has no proof artifact, or when the proof is a custom panel the person cannot open on their phone. The Accept card shows the commits and changed files the task produced; the anchors the brief names under `## Proof` are what the person checks them against. |
| `collie task accept <task>` | Accept a ready delivery: `ready → done`. |
| `collie task done <task>` | Finish a Task that should not continue. |

Use the canonical Task ref, such as `COLL-42`, throughout the Task, Decision, Receipt, and Proof.

A `spawn_task` about an object an active Task already covers is not created: the service answers
with a question ask Decision naming the candidates. Declare the object in `spawn.object` (or let the
Message's own object stand) and let the service decide.

Drivers record `status` and finish each round at `ready`. Every ready round adds its own Receipt; earlier rounds remain available in Receipts and the Detail delivery history.

## Answer a Question or a Task

Answer a question ask with a structured option, approve an approval ask, or snooze an ask:

```sh
collie reply --request-id <request_id> --option continue:<task_ref> --turn-id <id>
collie reply --request-id <request_id> --message "<comment>" --comment --turn-id <id>
collie question answer --request-id <approval_request_id> --option accept --turn-id <id>
collie question answer --request-id <request_id> --option later --snooze <timestamp> --turn-id <id>
```

An ordinary ready Task needs no ask. Accept its Receipt, close it, or send steering directly:

```sh
collie question answer --task <task_ref> --receipt <receipt_ref> --option accept --turn-id <id>
collie question answer --task <task_ref> --option archive --turn-id <id>
collie question answer --task <task_ref> --receipt <receipt_ref> --message "<steering>" --turn-id <id>
```

On the wire, Close is still `option: "archive"`; auto-archiving (`archived`, hidden from Inbox) is a separate store flag controlled by `tasks.archive_after`.

- An answer is an immutable human Message. Answering an ask uses its `request_id` (the ask Decision's id); ordinary Task steering does not need one. `collie reply` is an alias for `collie question answer`; `--comment` and replies without `--option` only record a human message and never settle a request.
- A structured question option `continue:<task_ref>` settles the request in the same round and appends an immutable continuation Decision for that Task (`running → needs-you → running`); an independent question's `answer` settles the request without a continuation Decision; `accept` requires `receipt_ref`, while `drop` / `archive` settle without continuing. The chosen Task stays on the card via `task_ref`.
- Task ready + Receipt directly yields Accept / Reply / Close render-time Suggestions. Accept and Close require no prior ask or new Decision; service writes human Reply + Task `done`.
- Task finalization never writes an answer to or supersedes linked asks. Only an explicit final non-`later` structured option settles an ask, or an explicit later ask Decision supersedes it with `supersedes_ref`. A question is derived as moot (no longer pending) once every bound Task is `done`, or the object (the context object, the object the bound Task covers, or for an independent question the object its source input names) is `closed` / `merged`; late replies then remain history only and never turn a moot ask back into a settled one. Otherwise linked asks remain pending; Settled = Task `done` AND no current pending ask.
- Clicking Reply or a Suggestion does not inherently create a Decision. For a structured question continuation, the service writes the continuation Decision in the same round; otherwise only a subsequent Assistant judgment to dispatch, continue, or deliver does.
- A final answer matches `request_id` and carries a non-`later`, non-empty structured `option`; free text, `--comment` and no-option replies are comments only. `later` only snoozes. Inbox active items derive from Tasks and pending ask Decisions: no final answer, not superseded, not moot, and the current time is later than the latest `snooze_until` across all `later` answers (immediately pending when none exists). Expiry makes the same ask pending again despite the retained later answer.
- High-risk execution requires the approval ask to remain current, unsuperseded, unsnoozed, and valid, plus a structured final answer matching `request_id` and the original immutable `action_ref`. Late answers to superseded or snoozed asks are history only and must never execute guarded actions. UI state, Suggestions, and natural language are not authorization.
- Pending Assistant invocations and internal failures create no Decision, ask, Inbox entry, or notification, and no pre-output pending Todo projection. A noop Decision is valid history but creates no active entry or notification. Only an actual new Task or actionable ask notifies.

## Retry an authorized delivery

```sh
collie decision deliver --decision <decision_id>
```

Use this only to retry the same authorized `emit_command`. The approval ask must still be current, unsuperseded, unsnoozed, and valid, and the service must already have validated a structured final answer against its `request_id` and original `action_ref`; revalidate those facts at retry time. Late answers to superseded or snoozed asks are history only. Retry does not rewrite the Decision, create an ask, or advance the Task.

`collie decision retry --message <message_id>` asks the Assistant to judge a message again; it is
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
returns at once and the Assistant offers the person to file it. Carry on either way, and put no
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
