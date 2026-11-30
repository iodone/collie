#!/usr/bin/env python3
"""Private Coordinator handoff adapter invoked only by CollieService."""

import argparse
import base64
import datetime as dt
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys


CLEAN_ENV = (
    "for v in $(env | sed -nE 's/^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_[A-Za-z0-9_]+)=.*/\\1/p' "
    "| grep -vE '^CLAUDE_CODE_(USE|SKIP|DISABLE|ENABLE|MAX|OAUTH|CLIENT|API)_'); do unset \"$v\"; done;"
)


class RestartError(Exception):
    pass


def _run(args, *, timeout=300, input_text=None):
    try:
        return subprocess.run(args, capture_output=True, text=True, input=input_text, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as exc:
        raise RestartError(f"cannot run {args[0]}: {exc}") from exc


def _hc(*args, timeout=300, input_text=None, required=True):
    result = _run(["hc", *map(str, args)], timeout=timeout, input_text=input_text)
    if required and result.returncode != 0:
        raise RestartError((result.stderr or result.stdout or f"hc {args[0]} failed").strip())
    return result


def _hc_json(*args):
    result = _hc(*args)
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise RestartError(f"hc {args[0]} returned invalid JSON") from exc


def _template(path: Path):
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return None
    match = re.match(r"^---\n([\s\S]*?)\n---\n?", text)
    if not match:
        return "", text
    command = ""
    for line in match.group(1).splitlines():
        if line.startswith("command:"):
            command = line.split(":", 1)[1].strip()
            break
    return command, text[match.end():]


def _find_log(info: dict, old: str, app: str, pid: str, created: int, cwd: str, home: Path) -> str | None:
    if app == "claude-code" and pid:
        try:
            meta = json.loads((home / ".claude" / "sessions" / f"{pid}.json").read_text())
            sid = meta.get("sessionId")
            if sid:
                found = list((home / ".claude" / "projects").rglob(f"{sid}.jsonl"))
                if found:
                    return str(found[0])
        except (OSError, json.JSONDecodeError):
            pass
    if not created:
        return None
    roots = [home / ".claude" / "projects", home / ".codex" / "sessions",
             home / ".pi" / "agent" / "sessions", home / ".local" / "share" / "opencode"]
    candidates = []
    for root in roots:
        if not root.exists():
            continue
        for path in root.rglob("*"):
            if path.is_file() and path.suffix in {".jsonl", ".json"}:
                try:
                    if path.stat().st_mtime >= created / 1000 - 1:
                        if cwd.encode() in path.read_bytes():
                            candidates.append((path.stat().st_mtime, path))
                except OSError:
                    pass
    return str(max(candidates)[1]) if candidates else None


def _resume_argv(argv):
    """A resumed Claude session already has its system prompt; passing it again exits 129."""
    out, skip = [], False
    for value in argv:
        if skip:
            skip = False
            continue
        if value in {"--append-system-prompt", "--system-prompt"}:
            skip = True
            continue
        if value.startswith("--append-system-prompt=") or value.startswith("--system-prompt="):
            continue
        out.append(value)
    return out


def coordinator_restart(args) -> int:
    """Restart an agent in its tab; Coordinator stays parked behind its chat."""
    old = args.terminal
    if "/" in old:
        raise RestartError("local coordinator restart requires a local terminal address")
    argv = json.loads(args.argv) if args.argv else []
    if not isinstance(argv, list) or not all(isinstance(x, str) for x in argv):
        raise RestartError("--argv must be a JSON array of strings")
    if args.resume:
        argv = _resume_argv(argv)
    home = Path.home()
    info = _hc_json("get", old, "--json")
    labels = info.get("labels") or {}
    space = labels.get("herdr.space") or ""
    tab = labels.get("herdr.tab") or labels.get("herdr.coordinator.tab") or ""
    role = labels.get("herdr.role") or ""
    chat = args.chat or labels.get("herdr.chat") or ""
    if not ((space and tab) or chat):
        raise RestartError("the terminal has no space/tab or chat pane")
    cwd = info.get("cwd") or ""
    app = (info.get("status") or {}).get("app") or info.get("agent") or ""
    pid = str((info.get("foreground") or {}).get("pid") or "")
    created = int(info.get("created_ms") or 0)

    handoff_dir = Path(os.environ.get("HERDR_APP_HOME", home / ".config" / "herdr-app")) / "data" / "coordinator" / "handoff"
    handoff_dir.mkdir(parents=True, exist_ok=True)
    screen = handoff_dir / f"{old}-{int(dt.datetime.now().timestamp())}.txt"
    read = _hc("read", old, "--lines", "400", required=False)
    screen.write_text(read.stdout or "", encoding="utf-8")
    log = _find_log(info, old, app, pid, created, cwd, home)
    was = app or "the previous agent"
    handoff = f"You are taking over this tab from {was} ({old}), which was restarted."
    if log:
        handoff += f" Its session log is {log}: read the recent part to pick up where it left off."
    handoff += f" Its last screen is saved in {screen}."

    if role == "coordinator":
        workers = set()
        for term in _hc_json("ls", "--json").get("terminals", []):
            if term.get("parent") == old:
                workers.add(term.get("address"))
        for term in _hc_json("ls", "--json", "--label", f"herdr.coordinator={tab}").get("terminals", []):
            if term.get("address") != old:
                workers.add(term.get("address"))
        if workers:
            listed = []
            for worker in sorted(x for x in workers if x):
                _hc("label", worker, f"herdr.coordinator={tab}", required=False)
                item = _hc_json("get", worker, "--json")
                listed.append(f" {worker} ({item.get('name') or (item.get('labels') or {}).get('where') or ''})")
            handoff += (" Workers the previous coordinator started, still running:" + "".join(listed)
                        + f". They report to {old}: watch each with hc wait <t> and tell each to report to you from now on.")

    new_labels = ["--label", f"herdr.space={space}", "--label", f"herdr.tab={tab}"]
    if role == "coordinator":
        new_labels += ["--label", "herdr.role=coordinator"]
    if chat:
        origin = labels.get("herdr.chat.origin") or old
        new_labels = ["--keep", "--label", f"herdr.chat={chat}", "--label", f"herdr.chat.origin={origin}"]
        for key in ("herdr.chat.slot", "herdr.coordinator.space", "herdr.coordinator.tab"):
            if labels.get(key):
                new_labels += ["--label", f"{key}={labels[key]}"]
        if role == "coordinator":
            new_labels += ["--label", "herdr.role=coordinator"]

    tpl = home / ".config" / "herdr-core" / "templates" / "coordinator.md"
    parsed = _template(tpl) or ("", "")
    own_command, body = parsed
    body = body.strip()

    if args.resume:
        if not argv:
            raise RestartError("--resume needs --argv")
        key = Path(argv[0]).name
        run = _hc("run", "--bg", "--json", "--no-parent", *(["--cwd", cwd] if cwd else []), *new_labels,
                  "--label", f"herdr.agent={key}", "--", "sh", "-c", CLEAN_ENV + ' exec "$@"', "herdr-clean", *argv)
        out = json.loads(run.stdout or "{}")
        new = out.get("address")
    elif not argv and role == "coordinator" and not own_command:
        run = _hc("run", "--bg", "--json", "--no-parent", *(["--cwd", cwd] if cwd else []), *new_labels, "coordinator", handoff)
        new = (json.loads(run.stdout or "{}")).get("address")
    else:
        if not argv and not (role == "coordinator" and own_command):
            raise RestartError("nothing to restart: pass --argv")
        if own_command and not argv:
            line = own_command[5:].strip() if own_command.startswith("exec ") else own_command.strip()
            key = Path(line.split()[0]).name
        else:
            line = shlex.join(argv)
            key = Path(argv[0]).name
            if key == "codex" and "--no-daemon" not in argv:
                line += " --no-daemon"
        msg = handoff
        if role == "coordinator" and body:
            is_claude = Path(line.split()[0]).name == "claude"
            if is_claude and "--append-system-prompt" not in line and "--system-prompt" not in line:
                if "--permission-mode" not in line:
                    line += " --permission-mode auto"
                encoded = base64.b64encode(body.encode()).decode()
                line += f" --append-system-prompt \"$(printf %s '{encoded}' | base64 -d)\""
            else:
                msg = body + "\n\n" + handoff
        one = f"herdr-handoff-{os.getpid()}"
        template = home / ".config" / "herdr-core" / "templates" / f"{one}.md"
        template.write_text(
            f"---\nname: {one}\ndescription: A one-off Herdr handoff, removed after use.\n"
            f"command: {CLEAN_ENV} exec {line}\n---\n{msg}\n", encoding="utf-8")
        try:
            run = _hc("run", "--bg", "--json", "--no-parent", *(["--cwd", cwd] if cwd else []), *new_labels,
                      "--label", f"herdr.agent={key}", one)
            out = json.loads(run.stdout or "{}")
            new = out.get("address")
            if new and out.get("first_message", {}).get("sent") is False:
                _hc("wait", new, "--timeout", "90", required=False)
                _hc("send", new, msg, required=False)
        finally:
            template.unlink(missing_ok=True)

    if not new:
        raise RestartError("the agent did not restart")
    _hc("kill", old, required=False)
    _hc("rm", old, required=False)
    print(new)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(prog="collie-coordinator-runtime")
    parser.add_argument("terminal")
    parser.add_argument("--argv")
    parser.add_argument("--chat")
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()
    try:
        return coordinator_restart(args)
    except RestartError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("cancelled", file=sys.stderr)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
