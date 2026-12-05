#!/usr/bin/env python3
"""A recording `hc` for parity runs (test/parity/harness.ts drives it).

Terminals live in the JSON file named by COLLIE_PARITY_STATE and every call is appended to
COLLIE_PARITY_TRACE. Addresses are handed out as t1, t2, ... so two runs of one scenario produce
the same trace. A call made by a task tracker (`_track`) is marked, so the harness can drop the
polling a started task does in the background.
"""
import json
import os
import subprocess
import sys

STATE = os.environ["COLLIE_PARITY_STATE"]
TRACE = os.environ["COLLIE_PARITY_TRACE"]

VALUE_FLAGS = {"--label", "--on", "--parent", "--name", "--cwd", "--timeout", "--lines", "--machine"}
BOOL_FLAGS = {"--json", "--all", "--bg", "--no-parent", "--outlive-parent", "--keep", "--rm", "--table", "--no-notify"}


def parse(argv):
    flags, labels, rest, i = {}, {}, [], 0
    while i < len(argv):
        arg = argv[i]
        if arg in VALUE_FLAGS:
            value = argv[i + 1] if i + 1 < len(argv) else ""
            if arg == "--label":
                key, _, val = value.partition("=")
                labels[key] = val
            else:
                flags[arg] = value
            i += 2
        elif arg in BOOL_FLAGS:
            flags[arg] = True
            i += 1
        else:
            rest.append(arg)
            i += 1
    return flags, labels, rest


def load():
    with open(STATE) as f:
        return json.load(f)


def save(state):
    temporary = STATE + ".tmp"
    with open(temporary, "w") as f:
        json.dump(state, f, indent=2, sort_keys=True)
    os.replace(temporary, STATE)


def caller():
    try:
        out = subprocess.run(["ps", "-o", "command=", "-p", str(os.getppid())], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return "unknown"
    return "tracker" if "_track" in out else "cli"


def emit(data):
    print(json.dumps(data))


argv = sys.argv[1:]
with open(TRACE, "a") as f:
    f.write(json.dumps({"by": caller(), "argv": argv, "cwd": os.getcwd()}) + "\n")

state = load()
terminals = state.setdefault("terminals", {})
flags, labels, rest = parse(argv)
command = rest[0] if rest else ""
tail = rest[1:]
if tail and tail[0] == "--":
    tail = tail[1:]

if command == "run" and (flags.get("--name") == "herdr-automations" or (tail and tail[-1] == "scheduler")):
    # The vendored command's own scheduler, not a terminal a task started: the ported layer never
    # wakes it (the service is the scheduler), so it takes no address and leaves no terminal.
    emit({"address": "herdr-automations"})
elif command == "run":
    address = f"t{state.get('next', 1)}"
    state["next"] = state.get("next", 1) + 1
    # An agent in the foreground with no pid: the tracker sees it working and writes nothing.
    terminals[address] = {
        "address": address,
        "state": "live",
        "status": {"app": "codex", "state": "working"},
        "foreground": {"name": "codex"},
        "labels": dict(labels),
        "parent": flags.get("--parent"),
        "name": flags.get("--name"),
        "cwd": flags.get("--cwd") or os.getcwd(),
        "argv": tail,
    }
    save(state)
    emit({"address": address})
elif command == "get":
    address = tail[0] if tail else ""
    emit(terminals.get(address) or {"address": address, "state": "gone"})
elif command == "ls":
    live = [t for t in terminals.values() if flags.get("--all") or t.get("state") == "live"]
    for key, value in labels.items():
        live = [t for t in live if (t.get("labels") or {}).get(key) == value]
    emit({"terminals": live})
elif command == "kill":
    address = tail[0] if tail else ""
    if address in terminals:
        terminals[address]["state"] = "finished"
        save(state)
    emit({})
elif command == "label":
    address = tail[0] if tail else ""
    terminal = terminals.setdefault(address, {"address": address, "state": "live", "labels": {}})
    for pair in tail[1:]:
        key, _, value = pair.partition("=")
        terminal.setdefault("labels", {})[key] = value
    save(state)
    emit({})
else:
    emit({})
