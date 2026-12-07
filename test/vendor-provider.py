#!/usr/bin/env python3
"""The vendored command's provider judgements for fixed inputs, as JSON.

test/provider.test.ts runs this and compares the ported kernel with it, so the two cannot drift.
"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import provider  # noqa: E402

CASES = [
    ("", "", 0), ("", "server_overloaded", 0), ("", "unauthorized", 0), ("", "usage_limit_exceeded", 0),
    ("You have hit your usage limit; resets at 5pm", "", 0), ("", "context_window_exceeded", 0),
    ("", "model_not_found", 0), ("", "", 429), ("", "", 529), ("", "", 503), ("", "", 400),
    ("rate limit exceeded", "", 0), ("The model is at capacity", "", 0), ("socket hang up", "", 0),
    ("something odd", "", 0), ("please run /login", "", 0), ("", "rate_limit", 0),
    ("Out of allowance: try again after 3 hours", "", 0), ("", "", 401), ("", "bad_request", 0),
    ("The model does not exist", "", 0),
]

LOG = [
    {"type": "user", "message": {"content": "do the thing"}},
    {"type": "assistant", "isApiErrorMessage": True, "uuid": "u1", "timestamp": "2026-12-01T10:00:00.000Z",
     "message": {"content": [{"text": "API error 529"}]}, "error": "server_overloaded", "apiErrorStatus": 529},
    {"type": "user", "message": {"content": "Your last turn was cut off by the model's provider (x). Carry on"}},
    {"type": "assistant", "isApiErrorMessage": True, "uuid": "u2", "timestamp": "2026-12-01T10:05:00.000Z",
     "message": {"content": [{"text": "API error 529"}]}, "error": "server_overloaded", "apiErrorStatus": 529},
    {"type": "assistant", "message": {"content": [{"type": "text", "text": "working"}]}},
    {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1",
                                     "error": {"message": "stream disconnected", "codex_error_info": "response_stream_disconnected"}}},
]

# A person's own words start the count again; a nudge does not.
RESET = LOG[:2] + [{"type": "user", "message": {"content": "are you there?"}}] + LOG[2:]


def main():
    handle = tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False)
    for entry in LOG:
        handle.write(json.dumps(entry) + "\n")
    handle.close()
    cut = provider.provider_cut(handle.name)
    reset_handle = tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False)
    for entry in RESET:
        reset_handle.write(json.dumps(entry) + "\n")
    reset_handle.close()
    reset = provider.provider_cut(reset_handle.name)
    print(json.dumps({
        "errors": [{"words": w, "code": c, "status": s, **provider.provider_error(w, c, s)} for w, c, s in CASES],
        "cut": cut,
        "cut_after_person": reset,
        "none": provider.provider_cut(""),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
