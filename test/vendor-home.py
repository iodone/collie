#!/usr/bin/env python3
"""The vendored command's judging of a machine's health, and the lines it tells, for fixed reports.

test/home.test.ts runs this and compares the ported kernel with it, so the two cannot drift. The
clock is fixed here.
"""
import json
import os
import sys
import time

os.environ["TZ"] = "UTC"
time.tzset()
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import home  # noqa: E402

NOW = 1_700_000_000_000
home.now = lambda: NOW

HEALTH = {"at": NOW, "cores": 8, "load": 14.0, "cpu": 175, "mem_total": 1, "mem_used": 1, "memory": 95, "disk": 92,
          "disks": [{"path": "/", "pct": 92, "free_gb": 40}, {"path": "/tmp", "pct": 10, "free_gb": 90}]}
CALM = dict(HEALTH, load=1.0, cpu=13, memory=50, disk=50)
REP = {"health": HEALTH, "top": {"memory": ["node 2.1 GB (pid 5)"], "cpu": ["node 80% (pid 5)"]},
       "stuck": [{"pid": 5, "name": "node", "args": "node build", "hours": 2.5, "share": 0.98, "start": NOW // 1000 - 9000},
                 {"pid": 6, "name": "pytest", "args": "pytest -x", "hours": 1.0, "share": 0.95, "start": NOW // 1000 - 3600}],
       "worktrees": [{"path": "~/wt/repo/task-1", "task": "FOLD-1", "state": "done", "days": 3, "dirty": True},
                     {"path": "~/wt/repo/orphan", "task": None, "state": None, "days": None, "dirty": False}]}
ROWS = [{"pid": 5, "name": "node", "args": "node build", "up": 9000, "cpu_s": 8800, "cpu": 98.0, "rss": 2 * 2 ** 30},
        {"pid": 6, "name": "pytest", "args": "pytest -x", "up": 3600, "cpu_s": 3400, "cpu": 95.0, "rss": 512 * 2 ** 20},
        {"pid": 7, "name": "vim", "args": "vim notes.md", "up": 600, "cpu_s": 3, "cpu": 0.5, "rss": 64 * 2 ** 20}]

st = {}
first = home.health_lines(None, REP, st)
again = home.health_lines(None, REP, st)
back = home.health_lines(None, {**REP, "health": CALM, "stuck": [], "worktrees": []}, st)
st2 = {}
vm = home.health_lines("vm-b", REP, st2)
hold = {}
over = home.judge(hold, HEALTH)
held = home.judge(over[0], HEALTH)
late = home.judge({**over[0], "cpu": {"since": NOW - 200_000}}, HEALTH)

print(json.dumps({
    "now": NOW,
    "meters_words": {"busy": home.meters_words(HEALTH), "calm": home.meters_words(CALM)},
    "tagged": {"plain": home.tagged("herdr-health", 'a <b> & "c"', machine="", event="x"),
               "none": home.tagged("herdr-overview", "text", machine=None, space="Shop")},
    "judge": {"over": [over[0], over[1]], "held": [held[0], held[1]], "late": [late[0], late[1]]},
    "health_lines": {"first": first, "again": again, "back": back, "vm": vm, "state": st, "state_vm": st2},
    "stuck": home.stuck(ROWS),
    "top": home.top(ROWS),
}, ensure_ascii=False))
