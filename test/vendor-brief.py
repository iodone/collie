#!/usr/bin/env python3
"""The vendored command's brief and handoff for fixed inputs, as JSON.

test/task-brief.test.ts runs this and compares the ported kernel's words with it, so the two cannot
drift. Everything a machine would change is fixed here: the role's instructions, the browser's
command, whether feedback is offered, and the settings file.
"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

settings = {"tasks": {"worktrees": False}, "driver": {"agent": "claude", "model": "sonnet"}}
handle = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
json.dump(settings, handle)
handle.close()
os.environ["COLLIE_TASK_SETTINGS"] = handle.name

from herdr_task import feedback, launch  # noqa: E402  (the settings file has to exist first)

launch.instructions = lambda role: "WORKER INSTRUCTIONS"
launch.browser_line = lambda: " BROWSER LINE"
# closing_line imports feedback_on inside itself, so the module's own name is the one to fix.
feedback.feedback_on = lambda space=None, d=None: True

TASK = {"id": 1, "title": "Deliver the thing", "prompt": "Make it work", "mode": "here", "state": "todo",
        "created_at": 1, "space": "alpha", "worktree": None, "branch": None, "base": None,
        "start_notes": "Read the README", "finish_notes": "", "agents": []}
WORKTREE = dict(TASK, mode="worktree", worktree="/wt/x", branch="task/1-x", base="main", finish_notes="a\nb")


class Store:
    prefix = "FOLD"
    loc = {"folder": "/repo/collie", "kind": "folder"}

    def ref(self, task):
        return f"{self.prefix}-{task['id']}"


def main():
    store = Store()
    launch.feedback_on = lambda space=None, d=None: True
    out = {
        "brief": launch.brief(store, TASK, None, "alpha", ["claude"]),
        "brief_worktree": launch.brief(store, WORKTREE, None, "alpha", ["codex", "--no-daemon"]),
        "handoff": launch.handoff(store, TASK, {"agent": "claude", "log": "/tmp/log.jsonl"}, None, ["claude"]),
        "handoff_no_log": launch.handoff(store, TASK, {"agent": "codex"}, None, ["codex"]),
        "brief_no_feedback": None,
    }
    feedback.feedback_on = lambda space=None, d=None: False
    out["brief_no_feedback"] = launch.brief(store, TASK, None, "alpha", ["claude"])
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
