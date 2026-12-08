#!/usr/bin/env python3
"""The vendored command's autopilot commands on a fixed state, settings and window, as JSON.

test/autopilot-commands.test.ts replays the same steps against the ported commands and compares,
so the words a person reads cannot drift. The clock, the window, the caller's labels and the
delivery of a wake are fixed here.

`say` prints either the view or the words, so the sequence runs twice from the same fresh state:
once for the views (and the state and settings each step leaves), once for the words.
"""
import argparse
import contextlib
import io
import json
import os
import sys
import tempfile

os.environ["TZ"] = "UTC"
import time  # noqa: E402
time.tzset()

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "vendor", "herdr-task"))

HOME = tempfile.mkdtemp(prefix="collie-autopilot-commands-")
STORE = os.path.join(HOME, "tasks")
SETTINGS = os.path.join(HOME, "settings.json")
FOLDER = os.path.join(HOME, "folder")
STATE = os.path.join(STORE, ".autopilot.json")
os.makedirs(STORE, exist_ok=True)
os.makedirs(FOLDER, exist_ok=True)
os.environ["HOME"] = HOME
os.environ["COLLIE_TASK_STORE"] = STORE
os.environ["COLLIE_TASK_SETTINGS"] = SETTINGS

from herdr_task import autopilot as ap  # noqa: E402

NOW = 1_700_000_000_000
ap.now = lambda: NOW
ap.window_spaces = lambda: [{"id": "sp1", "name": "Collie", "folder": FOLDER}]
ap.caller_labels = lambda: {}
ap.ensure_scheduler = lambda quiet=False: None


def no_assistant(space, a):
    """This machine has no Assistant to wake: the pending wake says so, as the real delivery does
    when it finds none (the real one refuses to run hc under a changed HOME)."""
    a["pending"]["note"] = "Waiting for its Assistant to run"
    return None


ap.deliver = no_assistant

STEPS = [
    ["list"],
    ["on", "--space", "sp1"],
    ["list"],
    ["off", "--space", "sp1"],
    ["set", "--space", "sp1", "--every", "every 30 minutes", "--on", "ready,failed"],
    ["list"],
    ["set", "--space", "sp1", "--every", "default", "--on", "default"],
    ["set", "--everywhere", "--every", "every 2 hours"],
    ["list"],
    ["show", "--space", "sp1"],
    ["show", "--everywhere"],
    ["heartbeat"],
]


def reset():
    for path in (STATE, SETTINGS):
        try:
            os.remove(path)
        except OSError:
            pass


def args_for(argv, as_json):
    sub, *rest = argv
    args = argparse.Namespace(
        autopilot=sub, json=as_json, space=None, everywhere=False, here=False,
        every=None, on=None, heartbeat=None, direction=None, name=None, space_folder=None,
    )
    i = 0
    while i < len(rest):
        flag = rest[i]
        if flag in ("--everywhere", "--here"):
            setattr(args, flag[2:], True)
            i += 1
            continue
        setattr(args, flag[2:].replace("-", "_"), rest[i + 1])
        i += 2
    return args


def record():
    try:
        with open(STATE) as f:
            return json.load(f).get("spaces", {}).get("sp1") or {}
    except (OSError, ValueError):
        return {}


def settings_autopilot():
    try:
        with open(SETTINGS) as f:
            d = json.load(f)
    except (OSError, ValueError):
        return {}
    return {"everywhere": (d.get("everywhere") or {}).get("autopilot"), "sp1": ((d.get("spaces") or {}).get("sp1") or {}).get("autopilot")}


def sequence(as_json):
    reset()
    out = []
    for argv in STEPS:
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            ap.cmd_autopilot(args_for(argv, as_json))
        printed = buffer.getvalue().rstrip("\n")
        out.append({"printed": printed, "record": record(), "settings": settings_autopilot()})
    return out


views = sequence(True)
texts = sequence(False)
steps = []
for argv, view_step, text_step in zip(STEPS, views, texts):
    steps.append({
        "argv": argv,
        "view": json.loads(view_step["printed"]) if view_step["printed"] else None,
        "text": text_step["printed"],
        "record": {k: view_step["record"].get(k) for k in ("on", "name", "folder", "next_run", "pending", "applied")},
        "settings": view_step["settings"],
    })

print(json.dumps({"now": NOW, "home": HOME, "folder": FOLDER, "steps": steps}, ensure_ascii=False))
