#!/usr/bin/env python3
"""The vendored command's automation words, lookups, events and next times for fixed inputs, as JSON.

test/automations.test.ts runs this and compares the ported kernel and flow with it, so the two
cannot drift. The clock and the settings are fixed here.
"""
import json
import os
import sys
import time

# The test process runs in UTC (bun test); pin this one to it, so a rule's next time is the same
# moment on both sides.
os.environ["TZ"] = "UTC"
time.tzset()

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import agents, automations as au  # noqa: E402

NOW = 1_700_000_000_000  # Tue 2023-11-14 22:13:20 UTC
au.now = lambda: NOW
au.settings_for = lambda s, space=None: {"automations": {"enabled": space != "off"}}


class Store:
    prefix = "FOLD"
    loc = {"folder": "/repo/collie", "kind": "folder"}
    data = {"automations": []}

    def ref(self, task):
        return f"{self.prefix}-{task['id']}"


S = Store()
AUTO = {"id": 1, "title": "Nightly  build ", "prompt": "do it", "mode": "here", "agent": "codex", "on": ["ready", "failed"],
        "match": "nightly build", "space": "alpha", "paused": False, "next_run": NOW + 3_600_000, "last_run": None,
        "last_task": None, "last_error": None, "runs": [], "created": NOW - 86_400_000, "every": au.parse_every("weekdays 9:00")}
EVENT_AUTO = {"id": 2, "title": "On ready", "prompt": "", "mode": "here", "on": ["ready"], "paused": False, "runs": [], "space": None}


S.data["automations"] = [AUTO, EVENT_AUTO]


def facts(**over):
    base = {"id": 1, "ref": "FOLD-1", "title": "Ship it", "branch": None, "state": "running", "status": "working",
            "needs": None, "attention": None, "automation": None, "starting": False}
    base.update(over)
    return base


seen = {}
first = au.diff_events([facts()], seen)
seen2 = {}
au.diff_events([facts()], seen2)
second = au.diff_events([facts(status="done", needs="asks"), facts(id=2, state="ready"), facts(id=3, state="todo")], seen2)
third = au.diff_events([facts(status="stopped"), facts(id=2, state="ready"), facts(id=3, state="todo", attention="Couldn't start: x")], seen2)

out = {
    "now": NOW,
    "parse_on": {text: au.parse_on(text) for text in ("ready", "ready,failed", "ready failed", " READY , failed ")},
    "parse_on_bad": {},
    "find_auto": {},
    "auto_view": {"time": au.auto_view(S, AUTO), "event": au.auto_view(S, EVENT_AUTO)},
    "auto_line": {"time": au.auto_line(au.auto_view(S, AUTO)), "event": au.auto_line(au.auto_view(S, EVENT_AUTO)),
                  "paused": au.auto_line({**au.auto_view(S, AUTO), "paused": True}), "off": au.auto_line({**au.auto_view(S, AUTO), "enabled": False}),
                  "error": au.auto_line({**au.auto_view(S, AUTO), "last_error": {"message": "It has no space to start in."}})},
    "matches": {
        "words": au.matches(AUTO, {"title": "The nightly build again", "branch": None}),
        "words_missing": au.matches(AUTO, {"title": "Something else", "branch": None}),
        "none": au.matches(EVENT_AUTO, {"title": "Anything", "branch": None}),
        "branch": au.matches({"match": "branch:task/*"}, {"title": "x", "branch": "task/1-x"}),
        "branch_no": au.matches({"match": "branch:task/*"}, {"title": "x", "branch": "main"}),
    },
    "event_brief": {
        "own": au.event_brief("ready", {"ref": "FOLD-1", "title": "Ship   it "}),
        "here": au.event_brief("failed", {"ref": "FOLD-2", "title": "Other"}, {"machine": None, "folder": "/repo/other"}),
        "machine": au.event_brief("stalled", {"ref": "FOLD-3", "title": "Third"}, {"machine": "vm-b", "folder": "/srv/app"}),
    },
    "next_run": {
        "weekdays": au.next_run(au.parse_every("weekdays 9:00"), NOW),
        "daily": au.next_run(au.parse_every("daily 9:00,17:30"), NOW),
        "interval": au.next_run(au.parse_every("every 30 minutes"), NOW),
        "once_past": au.next_run(au.parse_every("once 2023-11-01 9:00"), NOW),
        "none": au.next_run(None, NOW),
    },
    "diff_events": {
        "first": [[ev, f["id"]] for ev, f in first],
        "second": [[ev, f["id"]] for ev, f in second],
        "third": [[ev, f["id"]] for ev, f in third],
        "seen": seen2,
    },
    "status_of": {
        "todo": agents.status_of({"state": "todo"}, []),
        "ready": agents.status_of({"state": "ready"}, [{"status": {"state": "working"}}]),
        "working": agents.status_of({"state": "running"}, [{"status": {"state": "idle"}}, {"status": "blocked"}]),
        "done": agents.status_of({"state": "running"}, [{"status": "done"}, {"status": "working"}]),
        "stopped": agents.status_of({"state": "running"}, []),
        "odd": agents.status_of({"state": "running"}, [{"status": "weird"}]),
    },
}
for text in ("nope", "ready,nope"):
    try:
        out["parse_on_bad"][text] = au.parse_on(text)
    except Exception as error:
        out["parse_on_bad"][text] = str(error)
for ref in ("A1", "1", "FOLD-A1", "fold-a1", "OTHER-A1", "x", "A9"):
    try:
        out["find_auto"][ref] = au.find_auto(S, ref)["id"]
    except Exception as error:
        out["find_auto"][ref] = str(error)
print(json.dumps(out, ensure_ascii=False))
