#!/usr/bin/env python3
"""The vendored command's feedback words, key, redaction and issue for fixed inputs, as JSON.

test/feedback.test.ts runs this and compares the ported kernel with it, so the two cannot drift.
The home directory and the words to hide are fixed here.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import feedback as fb  # noqa: E402

fb.HOME = "/home/me"
PRIVATE = ["Ada Lovelace", "Ada", "laptop"]
fb.private_words = lambda: PRIVATE

LINE = "Ready  refused my proof again"
TEXT = ("Key ghp_abcdefghijklmnopqrstuvwxyz012345 and API_KEY=hunter2\n"
        "bearer abcdefghijklmnop1234 and https://user:pw@example.com/x\n"
        "mail me at ada@example.com from /home/me/dev/app on laptop.tail.ts.net 10.0.0.7\n"
        "Ada Lovelace and Ada ran it on laptop; a long token " + "a1" * 20 + ".")
FIELDS = {"goal": "Prove the thing", "happened": "It refused", "tried": "", "expected": "It accepts",
          "fix": "Look at the check", "repro": "collie task ready\n" * 30}
ENV = {"collie": "1.2.3", "os": "macOS 15.0 (arm64)", "agent": "Claude Code 2.0", "surface": "the Herdr window"}

out = {
    "one_line": {text: fb.one_line(text) for text in ("  a   b  ", "", "x" * 200, "y" * 40)},
    "one_line_n": {"60": fb.one_line("z" * 100, 60)},
    "words_of": {"line": fb.words_of(LINE), "stop": fb.words_of("the a of it")},
    "key_of": {"line": fb.key_of(LINE), "other": fb.key_of("Ready refused my proof again!")},
    "trim": {"short": fb.trim("  hi  "), "none": fb.trim(None),
             "long": fb.trim("\n".join(f"line {n}" for n in range(30))),
             "wide": fb.trim("w" * 2000)},
    "redact": {"text": fb.redact(TEXT, PRIVATE), "plain": fb.redact("nothing to hide", PRIVATE)},
    "search_terms": {"line": fb.search_terms(LINE), "redacted": fb.search_terms("Ada on laptop")},
    "news_line": {"full": fb.news_line("FOLD-1", "Ship it", LINE, "what happened", "abc123"),
                  "bare": fb.news_line("t1", None, LINE, None, "abc123")},
    "offer_words": fb.offer_words(LINE, "abc123"),
    "issue_body": fb.issue_body(LINE, FIELDS, ENV, PRIVATE),
}
print(json.dumps(out, ensure_ascii=False))
