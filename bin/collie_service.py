"""Queries against the collie HTTP API, for Collie's UI transports."""

import http.client
import json
import os
from pathlib import Path
from urllib.parse import urlparse


def api_url() -> str:
    override = os.environ.get("COLLIE_API_URL")
    if override:
        return override.rstrip("/")
    state = Path(os.environ.get("COLLIE_STATE_DIR", "~/.local/state/collie")).expanduser()
    path = state / "api.json"
    if path.exists():
        try:
            api = json.loads(path.read_text())
            return f"http://{api['host']}:{api['port']}"
        except (ValueError, KeyError):
            pass
    raise SystemExit(f"the collie API is not running (no api.json at {path}; start the service or set COLLIE_API_URL)")


def service_get(route: str):
    url = api_url()
    parsed = urlparse(url)
    connection = http.client.HTTPConnection(parsed.hostname or "127.0.0.1", parsed.port or 80, timeout=120)
    try:
        connection.request("GET", route, headers={"connection": "close"})
        response = connection.getresponse()
        raw = response.read()
        status = response.status
    except OSError as exc:
        raise SystemExit(f"can't reach the collie API at {url}: {exc}")
    finally:
        connection.close()
    result = json.loads(raw.decode("utf-8") or "{}")
    if status != 200:
        raise SystemExit(str(result.get("error") or f"collie API returned {status}"))
    return result
