#!/usr/bin/env python3
"""The vendored command's reading of fixed agent logs, as JSON.

test/words.test.ts runs this and compares the ported reader with it, so the two cannot drift.
Everything a machine would change is fixed here: the clock, the home whose held asks are read,
and the terminals herdr would list.
"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import agents  # noqa: E402

NOW = 1_700_000_000_000
DIR = tempfile.mkdtemp(prefix="collie-words-")
agents.now = lambda: NOW
agents.HOME = DIR
agents.hc_json = lambda *args, **kwargs: {"terminals": []}

LOGS = {
    "plain": [{"type": "assistant", "message": {"content": [{"type": "text", "text": "All done. Waiting for your go on the screenshot?"}]}}],
    "short_ask": [{"type": "assistant", "message": {"content": [{"type": "text", "text": "I'll take the window 30s to test the menu. Go?"}]}}],
    "no_question": [{"type": "assistant", "message": {"content": [{"type": "text", "text": "Finished the migration.\nNothing else to do."}]}}],
    "chat_tags": [{"type": "assistant", "message": {"content": [{"type": "text", "text": "<herdr-news task=\"FOLD-1\" event=\"ready\">FOLD-1 is ready</herdr-news>\nDone, and it is ready?"}]}}],
    "person_last": [
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "Should I deploy?"}]}},
        {"type": "user", "message": {"content": "yes"}},
    ],
    "tool_open": [{"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "u1", "name": "Bash", "input": {"command": "npm test"}}]}}],
    "tool_done": [
        {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "u1", "name": "Bash", "input": {"command": "npm test"}}]}},
        {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "u1", "content": "ok"}]}},
    ],
    "plan_open": [{"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "p1", "name": "ExitPlanMode", "input": {}}]}}],
    "question_tool": [{"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": "q1", "name": "AskUserQuestion", "input": {"questions": [{"question": "Which database should the migration use?"}]}}]}}],
    "codex_tool": [{"type": "response_item", "payload": {"type": "function_call", "call_id": "c1", "name": "shell", "arguments": json.dumps({"command": ["ls", "-la"]})}}],
    "bg_running": [{"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "u1",
                                                             "content": "Command running in background with ID: abc123"}]}}],
    "bg_ended": [
        {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "u1",
                                                  "content": "Command running in background with ID: abc123"}]}},
        {"type": "queue-operation", "timestamp": "2023-11-14T22:13:20.000Z",
         "message": {"content": "<task-notification><task-id>abc123</task-id><status>completed</status></task-notification>"}},
    ],
    "codex_running": [{"type": "response_item", "timestamp": "2023-11-14T22:13:20.000Z", "payload": {
        "type": "function_call_output", "call_id": "c1", "output": "Process running with session ID 42"}}],
    "codex_exited": [
        {"type": "response_item", "timestamp": "2023-11-14T22:13:20.000Z", "payload": {
            "type": "function_call", "call_id": "c1", "arguments": json.dumps({"session_id": 42})}},
        {"type": "response_item", "timestamp": "2023-11-14T22:13:21.000Z", "payload": {
            "type": "function_call_output", "call_id": "c1", "output": '{"session_id": 42, "exit_code": 0}'}},
    ],
}
PATHS = {}
for name, lines in LOGS.items():
    path = os.path.join(DIR, f"{name}.jsonl")
    with open(path, "w") as handle:
        for line in lines:
            handle.write(json.dumps(line) + "\n")
    PATHS[name] = path


def task(name, **over):
    base = {"id": 1, "state": "running", "started_at": NOW - 3_600_000, "created_at": NOW - 3_600_000,
            "agents": [{"address": "t1", "agent": "claude", "at": NOW - 3_600_000, "log": PATHS[name]}],
            "progress": None, "worktree": None, "folder": "/repo/collie"}
    base.update(over)
    return base


def live(address="t1", **over):
    base = {"address": address, "state": "live", "status": {"state": "idle"}, "foreground": {"name": "claude"},
            "labels": {"herdr.task": "fold#1", "herdr.role": "worker"}}
    base.update(over)
    return base


PROGRESS = {"text": "waiting on CI", "set": NOW - 60_000, "at": NOW - 60_000}
STALE_PROGRESS = {"text": "waiting on CI", "set": NOW - 3_600_000, "at": NOW - 3_600_000}

out = {
    "fixtures": {"dir": DIR, "now": NOW, "paths": PATHS, "progress": PROGRESS, "stale_progress": STALE_PROGRESS},
    "spoken": {name: agents.spoken(text) for name, text in {
        "plain": "hi <hc no-reply/> there", "news": "<herdr-news task=\"FOLD-1\" event=\"ready\">x</herdr-news> done",
        "from": "<hc from=\"t2\"/>hello", "empty": "<no-reply>", "none": None}.items()},
    "asking_sentence": {name: agents.asking_sentence(text) for name, text in {
        "plain": "All done. Waiting for your go on the screenshot?", "short": "I'll take the window 30s to test the menu. Go?",
        "none": "Nothing to ask here.", "long": "A very long sentence that goes on and on and on and on and on and on. Go?"}.items()},
    "last_question": {name: agents.last_question(task(name)) for name in LOGS},
    "own_line": {
        "set": agents.own_line(task("plain", progress=PROGRESS)),
        "stale": agents.own_line(task("plain", progress=STALE_PROGRESS)),
        "by_herdr": agents.own_line(task("plain", progress=dict(PROGRESS, by="herdr"))),
        "none": agents.own_line(task("plain")),
        "after_person": agents.own_line(task("person_last", progress=PROGRESS)),
    },
    "last_words": {name: agents.last_words(task(name)) for name in LOGS},
    "permission_words": {
        "bash": agents.permission_words("Bash", {"command": "npm test"}, "/repo/collie"),
        "bash_list": agents.permission_words("Bash", {"command": ["npm", "run", "test"]}, "/repo/collie"),
        "write": agents.permission_words("Write", {"file_path": "/repo/collie/src/a.ts"}, "/repo/collie"),
        "write_home": agents.permission_words("Write", {"file_path": os.path.join(DIR, "notes.md")}, "/repo/collie"),
        "edit": agents.permission_words("Edit", {"file_path": "/elsewhere/deep/file.ts"}, "/repo/collie"),
        "glob": agents.permission_words("Glob", {"pattern": "**/*.ts"}, "/repo/collie"),
        "fetch": agents.permission_words("WebFetch", {"url": "https://github.com/a/b"}, "/repo/collie"),
        "search": agents.permission_words("WebSearch", {"query": "collie"}, "/repo/collie"),
        "mcp": agents.permission_words("mcp__linear__create_issue", {}, "/repo/collie"),
        "unknown": agents.permission_words("Weird", {}, "/repo/collie"),
        "none": agents.permission_words("", {}, "/repo/collie"),
    },
    "ask_reason": {
        "auth": agents.ask_reason(task("plain"), "t1", None, "auth", None),
        "req_bash": agents.ask_reason(task("plain"), "t1", {"tool_name": "Bash", "tool_input": {"command": "npm test"}, "cwd": "/repo/collie"}, None, None),
        "open_tool": agents.ask_reason(task("tool_open"), "t1", None, None, None),
        "plan": agents.ask_reason(task("plan_open"), "t1", None, None, None),
        "question_tool": agents.ask_reason(task("question_tool"), "t1", None, None, None),
        "codex_tool": agents.ask_reason(task("codex_tool"), "t1", None, None, None),
        "done_tool": agents.ask_reason(task("tool_done"), "t1", None, None, None),
        "permission_msg": agents.ask_reason(task("plain"), "t1", None, "permission", "approve Bash: npm test"),
        "nothing": agents.ask_reason(task("plain"), "t1", None, None, None),
    },
    "own_work": {
        "bg_running": agents.own_work(task("bg_running"), [live()]),
        "bg_ended": agents.own_work(task("bg_ended"), [live()]),
        "tool_open": agents.own_work(task("tool_open"), [live()]),
        "tool_done": agents.own_work(task("tool_done"), [live()]),
        "waits_on": agents.own_work(task("plain", progress=PROGRESS), [live()]),
        "waits_on_stale": agents.own_work(task("plain", progress=STALE_PROGRESS), [live()]),
        "asks_person": agents.own_work(task("plain"), [live()]),
        "codex_running": agents.own_work(task("codex_running"), [live()]),
        "codex_exited": agents.own_work(task("codex_exited"), [live()]),
        "blocked": agents.own_work(task("bg_running"), [live(status={"state": "blocked"})]),
        "reviewer": agents.own_work(task("bg_running"), [live(labels={"herdr.role": "reviewer", "herdr.task": "fold#1"})]),
    },
    "background_jobs": {name: [agents.background_jobs(PATHS[name])[0], agents.background_jobs(PATHS[name])[1]] for name in LOGS},
    "open_tool": {name: (lambda found: list(found) if found else None)(agents.open_tool(PATHS[name])) for name in LOGS},
}
print(json.dumps(out, ensure_ascii=False))
