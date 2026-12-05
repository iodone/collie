"""The vendored task options and agent argv, as an oracle: cases in, results out.

Reads a JSON array of cases on stdin and prints one result per case: {"ok": ...} or {"error": ...}.
test/task-options-parity.test.ts runs the same cases through the port and compares.
"""
import json
import os
import sys
import tempfile
from types import SimpleNamespace

sys.path.insert(0, sys.argv[1])
from herdr_task import settings as S  # noqa: E402


def store(folder):
    return SimpleNamespace(loc={"folder": folder})


def with_settings(case, body):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as handle:
        json.dump(case.get("settings") or {}, handle)
        path = handle.name
    S.SETTINGS = path
    try:
        return body(store(case["folder"]))
    finally:
        os.unlink(path)


def run(case):
    fn = case["fn"]
    if fn == "argv_for":
        return S.argv_for(case["pick"])
    if fn == "argv_model":
        model, effort = S.argv_model(case["argv"])
        return {"model": model, "effort": effort}
    if fn == "agent_key":
        return S.agent_key(case["argv"])
    if fn == "agent_argv":
        return S.agent_argv(case["key"])
    if fn == "worker_pick":
        return with_settings(case, lambda s: S.worker_pick(s, case["task"], case.get("space"), case.get("agent")))
    if fn == "worker_argv":
        return with_settings(case, lambda s: S.worker_argv(s, case["task"], case.get("space"), case.get("agent")))
    if fn == "by_layer":
        return with_settings(case, lambda s: S.by_layer(s, case.get("space"), case["section"], case.get("key"), case["value"], case["default"]))
    if fn == "task_settings":
        return with_settings(case, lambda s: S.task_settings(s, case["task"], case.get("space"), case.get("argv")))
    if fn == "set_task":
        task = dict(case["task"])
        S.set_task(task, case["key"], case["value"])
        return task
    if fn == "set_opts":
        task = dict(case["task"])
        S.set_opts(task, SimpleNamespace(**case["flags"]))
        return task
    raise SystemExit(f"unknown fn {fn}")


out = []
for case in json.load(sys.stdin):
    try:
        out.append({"ok": run(case)})
    except Exception as error:  # noqa: BLE001 - the message is the vendored one; the port only has to fail too
        out.append({"error": str(error)})
print(json.dumps(out))
