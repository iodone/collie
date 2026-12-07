#!/usr/bin/env python3
"""The vendored command's reading of a fixed backup, as JSON: the plan and the words it prints.

test/restore.test.ts runs this and compares the ported reader with it, so the two cannot drift.
"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import backups  # noqa: E402

FOLDER = tempfile.mkdtemp(prefix="collie-restore-")
PANES = {"type": "root", "children": [
    {"type": "block", "content": {"mod": "collie-chat", "props": {"terminal": "t1"}}},
    {"type": "split", "children": [{"type": "block", "content": {"terminal": "t2"}}]},
]}
DOC = {"spaces": [
    {"id": "sp0", "name": "Home", "folder": "/home/me", "tabs": [{"id": "tab1", "name": "Work", "root": PANES}]},
    {"id": "sp1", "name": "Shop", "folder": "/srv/shop", "tabs": []},
]}
with open(os.path.join(FOLDER, "this-computer.json"), "w") as f:
    json.dump({"machine": None, "doc": DOC, "version": 3,
               "terminals": [{"address": "t1", "agent": "claude", "cwd": "/home/me"}, {"address": "vm/t3", "agent": "codex"}]}, f)
with open(os.path.join(FOLDER, "vm-b.json"), "w") as f:
    json.dump({"machine": "vm-b", "doc": {"spaces": [{"id": "sp9", "name": "Remote", "folder": "/srv/app", "tabs": []}]},
               "terminals": [{"address": "t9", "agent": "bash", "cwd": "/srv/app"}]}, f)
with open(os.path.join(FOLDER, "broken.json"), "w") as f:
    json.dump({"machine": "vm-c", "error": "timed out"}, f)
with open(os.path.join(FOLDER, "sidebar.json"), "w") as f:
    json.dump({"collie.spaceIcons": {"sp0": "🏠", "vm-b/sp9": "🛒"}, "space.colors": {},
               "spaces-chat": {"sections": [{"name": "Mine", "spaces": ["sp0"]}], "pinned": ["vm-b/sp9"]}}, f)

captured = {}
backups.say = lambda args, data, text: captured.update(plan=data, text=text)


class Args:
    backup = FOLDER
    json = False


backups.cmd_restore_spaces(Args())
print(json.dumps({"plan": captured["plan"], "text": captured["text"], "folder": FOLDER}, ensure_ascii=False))
