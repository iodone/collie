"""Local Unix-socket queries for Collie UI transports."""

import http.client
import json
import os
import socket
from pathlib import Path


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path: Path):
        super().__init__("localhost", timeout=20)
        self.socket_path = socket_path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(120)
        self.sock.connect(str(self.socket_path))


def service_get(route: str):
    state = Path(os.environ.get("COLLIE_STATE_DIR", "~/.local/state/collie")).expanduser()
    connection = _UnixHTTPConnection(state / "service.sock")
    try:
        connection.request("GET", route, headers={"connection": "close"})
        response = connection.getresponse()
        raw = response.read()
        status = response.status
    except OSError as exc:
        raise SystemExit(f"can't reach collie service: {exc}")
    finally:
        connection.close()
    result = json.loads(raw.decode("utf-8") or "{}")
    if status != 200:
        raise SystemExit(str(result.get("error") or f"collie service returned {status}"))
    return result
