#!/usr/bin/env python3
"""The vendored command's reading of a fixed reach map, as JSON.

test/reach.test.ts runs this and compares the ported routes with it, so the two cannot drift.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import machines  # noqa: E402

GRAPH = {
    "host": "laptop", "user": "me", "os": "Darwin", "hc": True, "tools": "1.2.3",
    "core": {"id": "c-laptop", "name": "laptop"},
    "links": [
        {"how": "herdr-core", "to": "vm-demo", "id": "c-vm", "target": "vm-demo", "state": "connected", "ok": True,
         "next": {"host": "vm", "core": {"id": "c-vm", "name": "vm-demo"}, "links": [
             {"how": "ssh", "to": "vm-x", "id": "c-vmx", "ok": True, "state": "ok", "over": "ssh config",
              "next": {"host": "vmx", "core": {"id": "c-vmx", "name": "vm-x"}, "links": []}},
             {"how": "ssh", "to": "dead", "ok": False, "state": "no answer"},
         ], "assistants": [{"address": "t3", "space": "sp1", "space_name": "Shop", "folder": "/srv/shop"}]}},
        {"how": "ssh", "to": "laptop2", "id": "c-laptop", "ok": True, "state": "ok", "over": "ssh config"},
        {"how": "tailscale", "to": "phone", "target": "phone.tail.ts.net", "os": "iOS", "ok": True, "state": "online"},
        {"how": "ssh", "to": "broken", "ok": False, "state": "host key not trusted here", "next": {"error": "no answer"}},
    ],
    "spaces": [{"id": "sp0", "name": "Home", "folder": "/home/me"}],
    "assistants": [{"address": "t1", "space": "sp0", "space_name": "Home", "folder": "/home/me", "template": "coordinator", "name": "hat-1"}],
}
ROWS = machines.directory.__wrapped__ if False else None


def rows_of(graph):
    out = []
    for n in machines.nodes(graph):
        r = machines.route_text(n["route"])
        for a in n["node"].get("assistants") or []:
            out.append({"target": f"{r}/{a['address']}" if r else a["address"], "machine": (n["node"].get("core") or {}).get("name"),
                        "route": r or None, "how": [x["how"] for x in n["route"]], **a})
    return out


ROWS = rows_of(GRAPH)
TARGETS = ["t1", "vm-demo/t3", "sp0", "sp1", "vm-demo/sp1", "Shop", "vm-demo/Shop", "[#shop](space:vm-demo/sp1)",
           "space:sp1", "#sp0", "Home", "vm-demo", "nope", "vm-x/t9"]

# tell(): the message it builds and what it answers, with the delivery itself captured.
NOW = 1_700_000_000_000
machines.now = lambda: NOW
CAPTURED = []
machines.directory = lambda refresh=False, max_age=30000: ({"at": NOW, "graph": GRAPH}, ROWS)
machines.send_or_hold = lambda address, text, how="send": (CAPTURED.append({"how": "local", "address": address, "text": text, "kind": how}), "sent")[1]
machines._deliver = lambda names, hows, address, text: (CAPTURED.append({"how": "remote", "names": names, "hows": hows, "address": address, "text": text}), True)[1]
os.environ["HC_TERMINAL_ID"] = "t1"
TELL = {}
for target in ["t1", "vm-demo/t3", "sp0", "Shop", "vm-demo/Shop", "[#shop](space:vm-demo/sp1)", "nope", "Home"]:
    CAPTURED.clear()
    try:
        TELL[target] = {"result": machines.tell(target, "hi <there> & \"you\""), "sent": CAPTURED[0] if CAPTURED else None}
    except Exception as error:
        TELL[target] = {"error": str(error), "sent": CAPTURED[0] if CAPTURED else None}

print(json.dumps({
    "tell": TELL,
    "nodes": [{"route": machines.route_text(n["route"]), "name": n["name"], "host": n["node"].get("host")} for n in machines.nodes(GRAPH)],
    "edges": machines.edges(GRAPH),
    "rows": ROWS,
    "find": {t: [h["target"] for h in machines._find(ROWS, t)] for t in TARGETS},
    "path_back": {
        "from_vm_to_here": machines._path_back(GRAPH, "c-vm", "c-laptop"),
        "from_vmx_to_here": machines._path_back(GRAPH, "c-vmx", "c-laptop"),
        "from_here_to_vmx": machines._path_back(GRAPH, "c-laptop", "c-vmx"),
        "unknown": machines._path_back(GRAPH, "c-laptop", "c-none"),
    },
    "hops": {
        "core": machines._hops(["vm-demo"], ["herdr-core"], ["hc", "send", "t3", "hi"]),
        "ssh": machines._hops(["vm-x"], ["ssh"], ["hc", "send", "t3", "hi there"]),
        "two": machines._hops(["vm-demo", "vm-x"], ["herdr-core", "ssh"], ["hc", "send", "t3", "hi"]),
    },
}, ensure_ascii=False))
