#!/usr/bin/env python3
"""The vendored command's autopilot record, view and line for fixed inputs, as JSON.

test/autopilot.test.ts runs this and compares the ported kernel with it, so the two cannot drift.
The clock, the settings and the heartbeat file are fixed here.
"""
import json
import os
import sys
import tempfile

os.environ["TZ"] = "UTC"
import time  # noqa: E402
time.tzset()

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import autopilot as ap  # noqa: E402

NOW = 1_700_000_000_000
HOME = tempfile.mkdtemp(prefix="collie-autopilot-")
ap.now = lambda: NOW
ap.HOME = HOME
hb = os.path.join(HOME, "everywhere.md")
with open(hb, "w") as f:
    f.write("Push it forward.\n")
ap.heartbeat_path = lambda space=None: hb

CFG = {"everywhere": {"autopilot": {"every": "weekdays 9:00", "direction": "Ship the thing"}},
       "spaces": {"alpha": {"autopilot": {"every": "daily 8:00", "events": ["ready"]}}}}
STATE = {"version": 2, "spaces": {
    "alpha": {"on": True, "name": "Shop", "folder": "/srv/shop", "next_run": NOW + 3_600_000,
              "applied": {"on": True, "every": "weekdays 9:00", "events": []},
              "pending": {"reasons": ["schedule"], "at": NOW - 1000},
              "last_wake": {"at": NOW - 60_000, "reason": "schedule", "outcome": "Delivered"}, "wakes": [{"at": NOW - 60_000, "reason": "schedule", "outcome": "Delivered"}]},
    "beta": {"on": False, "folder": "/home/me"},
    "gamma": {"on": True, "folder": "/root"},
}, "everywhere": {}}

rec = json.loads(json.dumps(STATE["spaces"]["alpha"]))
ap.queue(rec, "event:ready HAT-4")
ap.queue(rec, "schedule")
ap.queue(rec, "event:ready HAT-4")
woken = json.loads(json.dumps(STATE["spaces"]["alpha"]))
ap.log_wake(woken, "run now", "Delivered", NOW)

sync_state = json.loads(json.dumps(STATE))
ap.sync(sync_state, CFG)
switched = json.loads(json.dumps(STATE))
switched["spaces"]["alpha"]["applied"] = {"on": False, "every": "weekdays 9:00", "events": []}
switched["spaces"]["alpha"]["on"] = True
ap.sync(switched, CFG)
turned_off = json.loads(json.dumps(STATE))
turned_off["spaces"]["alpha"]["applied"] = {"on": True, "every": "weekdays 9:00", "events": []}
turned_off["spaces"]["alpha"]["on"] = False
ap.sync(turned_off, CFG)

print(json.dumps({
    "now": NOW, "home": HOME,
    "when": {str(ms): ap.when(ms) for ms in (0, NOW, NOW + 3_600_000)},
    "current": {"starter": ap.current(ap.STARTER), "old": ap.current(ap.OLD_STARTERS[0]), "own": ap.current("My own words")},
    "blank": {"starter": ap.blank(ap.STARTER), "empty": ap.blank("   "), "own": ap.blank("words")},
    "heartbeat_of": {"alpha": list(ap.heartbeat_of("alpha", CFG)), "beta": list(ap.heartbeat_of("beta", CFG)),
                     "own": list(ap.heartbeat_of("alpha", {"spaces": {"alpha": {"autopilot": {"heartbeat": "Mine"}}}}))},
    "queue": rec["pending"], "log_wake": {"last": woken["last_wake"], "wakes": woken["wakes"]},
    "sync": {"steady": sync_state["spaces"], "switched_on": switched["spaces"]["alpha"], "turned_off": turned_off["spaces"]["alpha"]},
    "view": {"alpha": ap.view(STATE, "alpha", STATE["spaces"]["alpha"], CFG), "beta": ap.view(STATE, "beta", STATE["spaces"]["beta"], CFG),
             "gamma": ap.view(STATE, "gamma", STATE["spaces"]["gamma"], CFG)},
    "everywhere_view": ap.everywhere_view(STATE, CFG),
    "line_of": {"alpha": ap.line_of(ap.view(STATE, "alpha", STATE["spaces"]["alpha"], CFG)),
                "beta": ap.line_of(ap.view(STATE, "beta", STATE["spaces"]["beta"], CFG)),
                "gamma": ap.line_of(ap.view(STATE, "gamma", STATE["spaces"]["gamma"], CFG)),
                "everywhere": ap.line_of(ap.everywhere_view(STATE, CFG)),
                "unreachable": ap.line_of({"name": "Shop", "machine": "vm-b", "unreachable": True})},
    "shown_name": {"named": ap.shown_name({"name": "Shop"}), "tilde": ap.shown_name({"name": "~", "folder": "/srv/shop"}),
                   "home": ap.shown_name({"folder": HOME}), "root": ap.shown_name({"folder": "/root"}), "machine": ap.shown_name({"name": "Shop", "machine": "vm-b"})},
}, ensure_ascii=False))
