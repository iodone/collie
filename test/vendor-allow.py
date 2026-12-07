#!/usr/bin/env python3
"""The vendored command's answer to "is this shell command one of our own?", for fixed commands.

test/allow.test.ts runs this and compares the ported hook with it, so the two cannot drift.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import launch  # noqa: E402

launch.browser_path = lambda: "/usr/local/bin/herdr-browser"

COMMANDS = [
    "collie task status", "collie task ready", "collie task show 1", "collie task list --all",
    "collie task start 1", "collie task add \"x\"", "collie alert \"Deploy is down\" --body \"why\"",
    "collie feedback \"one line\"", "collie secret ask NAME", "collie secret run NAME -- npm test",
    "collie secret set NAME", "herdr-browser https://example.com", "/usr/local/bin/herdr-browser x",
    "collie task status && rm -rf /", "collie task status; ls", "collie task status > out",
    "collie task $(whoami)", "collie task status `id`", "collie  task   status",
    "collie task status --json", "collie task", "collie", "", "   ", "collie task 'status'",
    'collie task "status"', "collie task st\"at\"us", "collie task status\\ ", "collie alert",
    "COLLIE=1 collie task status", "collie task status # comment", "collie task status\ttabbed",
]
print(json.dumps({
    "own": {c: launch.own_command("collie-task", c) for c in COMMANDS},
    "words": {c: [w for w in __import__("re").findall(r"[^\s]+", c)][:0] for c in COMMANDS},
}, ensure_ascii=False))
