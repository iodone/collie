#!/usr/bin/env python3
"""The vendored command's settings block, schedule words, autopilot rules and reactions words for
fixed inputs, as JSON.

test/settings.test.ts runs this and compares the ported kernel with it, so the two cannot drift.
Everything a machine would change is fixed here: the clock and the Autopilot state.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import assistant_settings as as_, autopilot as ap, automations, feedback, reactions, settings  # noqa: E402

NOW = 1_700_000_000_000
as_.now = lambda: NOW
ap.now = lambda: NOW

BASE = {"tasks": {"worktrees": True, "base": "main", "start_notes": "Read the README", "finish_notes": ""},
        "driver": {"agent": "codex", "model": "gpt-5", "effort": "high"},
        "agents": {"reactions": True, "feedback": True}}
SETTINGS = {
    "empty": {},
    "everywhere": {"everywhere": BASE},
    "machine": {"everywhere": BASE, "machines": {"local": {"tasks": {"max_running": 3}, "driver": {"agent": "claude"}}}, "here": "local"},
    "space": {"everywhere": BASE, "spaces": {"alpha": {"tasks": {"worktrees": False, "base": ""},
                                                     "agents": {"reactions": False, "feedback_repo": "https://github.com/iodone/collie.git"},
                                                     "autopilot": {"every": "weekdays 9:00", "direction": "Ship the  thing "}}}},
    "old_reactions": {"everywhere": {"assistant": {"reactions": False}}},
    "argv_driver": {"everywhere": {"driver": {"argv": ["/usr/local/bin/codex", "--no-daemon"]}}},
    "notes_both": {"everywhere": {"tasks": {"start_notes": "a", "finish_notes": "b"}}},
}
AUTO = {
    "off": (False, "Every hour", ""),
    "on": (True, "Weekdays at 9:00", "Ship the thing"),
    "on_direction": (True, "Every 30 minutes", "Ship the thing"),
}
STATE = {"version": 2, "spaces": {"alpha": {"on": True}}, "everywhere": {"every": {"text": "daily 9:00", "kind": "at", "days": [0, 1, 2, 3, 4, 5, 6], "times": ["09:00"]}, "events": ["ready"]}}


def rows_of(name, space, auto):
    return as_.rows(space, SETTINGS[name], AUTO[auto])


out = {
    "now": NOW,
    "layers": {f"{name}/{space}": as_.layers(SETTINGS[name], space) for name, space in (("empty", None), ("machine", "alpha"), ("space", "alpha"), ("old_reactions", None))},
    "resolve": {name: as_.resolve(as_.layers(SETTINGS[name], "alpha")) for name in SETTINGS},
    "pick_words": {
        "pick": as_.pick_words({"agent": "codex", "model": "gpt-5", "effort": "high"}, "unset"),
        "argv": as_.pick_words({"argv": ["/usr/local/bin/codex", "--no-daemon"]}, "unset"),
        "none": as_.pick_words(None, "unset"),
        "empty": as_.pick_words({}, "unset"),
    },
    "rows": {f"{name}/{space}/{auto}": rows_of(name, space, auto) for name, space, auto in (
        ("empty", None, "off"), ("everywhere", "alpha", "off"), ("machine", "alpha", "on"),
        ("space", "alpha", "on"), ("space", "alpha", "on_direction"), ("old_reactions", None, "off"),
        ("argv_driver", None, "off"), ("notes_both", None, "off"))},
    "block": {f"{name}/{space}/{auto}": as_.block(rows_of(name, space, auto)) for name, space, auto in (
        ("empty", None, "off"), ("space", "alpha", "on"), ("notes_both", None, "off"))},
    "digest": {f"{name}/{space}/{auto}": as_.digest(rows_of(name, space, auto)) for name, space, auto in (
        ("empty", None, "off"), ("space", "alpha", "on"))},
    "parse": {"none": as_.parse(None), "empty": as_.parse(""), "some": as_.parse("agent:abc123,base:def456"), "broken": as_.parse("agent")},
    "notice": {
        "one": as_.notice([r for r in rows_of("space", "alpha", "on") if r["key"] == "base"]),
        "two": as_.notice([r for r in rows_of("space", "alpha", "on") if r["key"] in ("worktrees", "reactions")]),
        "autopilot": as_.notice([r for r in rows_of("space", "alpha", "on") if r["key"] == "autopilot"]),
        "feedback": as_.notice([r for r in rows_of("space", "alpha", "on") if r["key"] == "feedback"]),
    },
    "schedule": {
        "parse_every": {text: automations.parse_every(text) for text in (
            "hourly", "every hour", "every 30 minutes", "every 2 hours on weekdays from 8:00 to 18:00",
            "weekdays 9:00", "daily 9:00,17:30", "mon,thu 8:15", "at 9:00", "every 5 minutes")},
        "parse_days": {text: automations.parse_days(text) for text in ("", "daily", "weekdays", "weekends", "mon,thu", "every mon and fri")},
        "parse_hhmm": {text: automations.parse_hhmm(text) for text in ("9:00", "18.30", "09:05")},
        "days_words": {str(days): automations.days_words(days) for days in ([0, 1, 2, 3, 4, 5, 6], [0, 1, 2, 3, 4], [5, 6], [0, 3])},
        "trigger_words": {
            "at": automations.trigger_words({"every": automations.parse_every("weekdays 9:00,17:30")}),
            "interval": automations.trigger_words({"every": automations.parse_every("every 2 hours on weekdays from 8:00 to 18:00")}),
            "hour": automations.trigger_words({"every": automations.parse_every("hourly")}),
            "minutes": automations.trigger_words({"every": automations.parse_every("every 30 minutes")}),
            "events": automations.trigger_words({"on": ["ready", "stalled"]}),
            "both": automations.trigger_words({"every": automations.parse_every("daily 9:00"), "on": ["ready"]}),
            "none": automations.trigger_words({}),
        },
        "rule_of": {str(value): as_.ap.rule_of(value) if False else None for value in ()},
    },
    "autopilot": {
        "resolve_space": ap.resolve(STATE, STATE["spaces"]["alpha"], "alpha", SETTINGS["space"]),
        "resolve_everywhere": ap.resolve(STATE, None, None, SETTINGS["empty"]),
        "trigger_of": ap.trigger_of(ap.resolve(STATE, STATE["spaces"]["alpha"], "alpha", SETTINGS["space"])),
        "direction_of": {"alpha": ap.direction_of("alpha", SETTINGS["space"]), "none": ap.direction_of(None, SETTINGS["empty"])},
        "layers": {"space": ap.autopilot_layers(SETTINGS["space"], "alpha"), "empty": ap.autopilot_layers(SETTINGS["empty"], None)},
    },
    "reactions": {
        "on": {space: settings.reactions_on(space, SETTINGS[name]) for name, space in (("empty", None), ("everywhere", "alpha"), ("space", "alpha"), ("old_reactions", None))},
        "scope": {space: reactions.scope_of(space, SETTINGS[name]) for name, space in (("empty", None), ("everywhere", "alpha"), ("space", "alpha"), ("old_reactions", None))},
        "feedback_on": {space: feedback.feedback_on(space, SETTINGS[name]) for name, space in (("empty", None), ("space", "alpha"))},
        "feedback_repo": {name: feedback.feedback_repo(SETTINGS[name]) for name in SETTINGS},
        "repo_of": {value: feedback.repo_of(value) for value in ("iodone/collie", "https://github.com/iodone/collie.git", "www.github.com/a/b/", "nope", None)},
        "told": {"on": reactions.told(True), "off": reactions.told(False), "on_space": reactions.told(True, "space")},
        "agent_note_words": {"on": reactions.GUIDE, "off": reactions.OFF},
    },
}
print(json.dumps(out, ensure_ascii=False))
