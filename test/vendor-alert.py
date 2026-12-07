#!/usr/bin/env python3
"""The vendored command's alert for fixed callers, as JSON.

test/alert.test.ts runs this and compares the ported alert with it, so the two cannot drift.
Everything a machine would change is fixed here: the clock, the alert's id, the caller's labels,
herdr's answer and the list an alert --task names.
"""
import json
import os
import sys
import tempfile

# The list a task label names is looked up in the store: an empty one, so the answer is the same
# on every machine.
os.environ["COLLIE_TASK_STORE"] = tempfile.mkdtemp(prefix="collie-alert-")
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import commands  # noqa: E402

NOW = 1_700_000_000_000
commands.now = lambda: NOW
commands.secrets.token_hex = lambda n: "abc123ef"


class Args:
    def __init__(self, **kw):
        self.title, self.body, self.task, self.folder, self.json = "", "", None, None, True
        self.__dict__.update(kw)


class Ran:
    returncode = 0
    stdout = ""
    stderr = ""


def capture(labels, args, folder=None):
    """cmd_alert with everything but the label it writes fixed; returns the label value."""
    sent, out = [], []
    commands.caller_labels = lambda: labels
    commands.run = lambda argv, **kw: (sent.append(argv), Ran())[1]
    commands.say = lambda args, data, text: out.append(data)
    os.environ["HC_TERMINAL_ID"] = "t9"
    commands.cmd_alert(args)
    return sent[0][3].split("=", 1)[1], out[0]


CASES = {
    "plain": ({"herdr.role": "worker"}, Args(title="  Deploy   is down ", body="Checks fail on main since 12:40")),
    "no_body": ({}, Args(title="Deploy is down")),
    "task_label": ({"herdr.task": "work-collie#12"}, Args(title="Deploy is down", body="why")),
    "long": ({}, Args(title="x" * 200, body="y" * 400)),
    "empty_title": ({}, Args(title="   ")),
    "too_long": ({}, Args(title="x" * 241)),
}
out = {"now": NOW, "alerts": {}}
for name, (labels, args) in CASES.items():
    try:
        label, said = capture(labels, args)
        out["alerts"][name] = {"label": label, "said": said}
    except Exception as error:  # the vendored Fail
        out["alerts"][name] = {"error": str(error)}
print(json.dumps(out, ensure_ascii=False))
