#!/usr/bin/env python3
"""The vendored command's news lines, events and stalls for fixed tasks, as JSON.

test/news.test.ts runs this and compares the ported kernel with it, so the two cannot drift. The
clock is fixed here; the stalls are worked out from fixed activity times.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import agents, news, takeover  # noqa: E402

NOW = 1_700_000_000_000
news.now = lambda: NOW
agents.now = lambda: NOW


class Store:
    prefix = "FOLD"
    loc = {"folder": "/repo/collie", "kind": "folder"}

    def ref(self, task):
        return f"{self.prefix}-{task['id']}"


S = Store()


def task(**over):
    base = {"id": 1, "title": "  Ship   the  thing ", "state": "running", "prompt": "", "space": "alpha",
            "summary": None, "agents_md": None, "progress": None, "backup": None, "back": None, "retry": None,
            "started_at": NOW - 3_600_000, "created_at": NOW - 3_600_000, "agents": [], "archived": None}
    base.update(over)
    return base


VIEWS = {
    "ready": {"status": "ready", "needs": None, "why": None},
    "done": {"status": "done", "needs": None, "why": None},
    "needs": {"status": "needs", "needs": "reply", "why": "Waiting for your go on the screenshot?"},
    "needs_none": {"status": "needs", "needs": None, "why": None},
    "stopped": {"status": "needs", "needs": "stopped", "why": "Agent stopped"},
    "provider": {"status": "needs", "needs": "provider", "why": "Out of allowance until 5pm"},
    "couldnt": {"status": "needs", "needs": "attention", "why": "Couldn't start: no machine"},
    "working": {"status": "working", "needs": None, "why": None},
    "todo": {"status": "todo", "needs": None, "why": None},
}

out = {
    "now": NOW,
    "minutes": {str(n): news.minutes(n) for n in (0, 0.5, 1, 5, 59, 60, 90, 120, 200)},
    "news_line": {
        "ready": news.news_line(S, task(summary="It works", agents_md="Use pnpm"), VIEWS["ready"], "ready"),
        "ready_plain": news.news_line(S, task(), VIEWS["ready"], "ready"),
        "needs": news.news_line(S, task(), VIEWS["needs"], "needs-you"),
        "needs_default": news.news_line(S, task(), VIEWS["needs_none"], "needs-you"),
        "failed": news.news_line(S, task(), VIEWS["stopped"], "failed"),
        "stalled": news.news_line(S, task(), VIEWS["working"], "stalled", "went quiet: nothing for 25 min"),
        "working_again": news.news_line(S, task(), VIEWS["working"], "working-again"),
        "working_again_why": news.news_line(S, task(back={"why": "its agent took it up"}), VIEWS["working"], "working-again"),
        "backup": news.news_line(S, task(backup={"from": "claude", "to": "codex", "why": "Out of allowance"}), VIEWS["working"], "backup",
                                 takeover.backup_news(task(backup={"from": "claude", "to": "codex", "why": "Out of allowance"}))),
        "done": news.news_line(S, task(), VIEWS["done"], "done"),
        "escaped": news.news_line(S, task(title='Fix <b> & "quotes"'), VIEWS["ready"], "ready"),
    },
    # news_state works the event out of the view people see: the view is fixed here.
    "event": {name: news.news_state(S, task(), [])[1] if False else None for name in VIEWS},
    "backup_news": {
        "codex": takeover.backup_news(task(backup={"from": "claude", "to": "codex", "why": "Out of allowance"})),
        "other": takeover.backup_news(task(backup={"from": "claude", "to": "gemini", "why": "Signed out"})),
    },
    "stall": {
        "quiet": list(news.stall_of(task(), VIEWS["working"], [])) if False else None,
        "not_working": None,
        "retry": None,
    },
}
# stall_of works from the task's own activity (its log and status); with no agents and an old
# start it is quiet, and a report far past its time is late.
for name, view in VIEWS.items():
    news.view = lambda s, t, live=None, _view=view: _view
    out["event"][name] = news.news_state(S, task(), [])[1]
news.view = lambda s, t, live=None: VIEWS["working"]

out["stall"] = {
    "quiet": list(news.stall_of(task(), VIEWS["working"], []) or []),
    "not_working": news.stall_of(task(), VIEWS["ready"], []),
    "retry": news.stall_of(task(retry={"address": "t1"}), VIEWS["working"], []),
    # A report far past its own time, with the agent active since: late, not quiet.
    "late": list(news.stall_of(task(progress={"left": 30 * 60000, "at": NOW - 120 * 60000}), VIEWS["working"],
                               [{"status_ms": NOW - 1000}]) or []),
    "on_time": news.stall_of(task(progress={"left": 30 * 60000, "at": NOW - 40 * 60000}), VIEWS["working"],
                             [{"status_ms": NOW - 1000}]),
    "just_started": news.stall_of(task(started_at=NOW - 1000, agents=[{"at": NOW - 1000}]), VIEWS["working"], []),
}
print(json.dumps(out, ensure_ascii=False))
