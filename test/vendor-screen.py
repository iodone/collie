#!/usr/bin/env python3
"""The vendored command's reading of fixed screen repaints, as JSON.

test/screen.test.ts runs this and compares the ported parser with it, so the two cannot drift.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "herdr-task"))

from herdr_task import news  # noqa: E402

RAWS = {
    "empty_prompt": "\x1b[2J\x1b[H\x1b[1;1H❯ \x1b[2mtry \"fix the login\"\x1b[0m",
    "typed": "\x1b[2J\x1b[Hsome output\r\n❯ fix the login bug\x1b[0m",
    "two_lines": "\x1b[H\x1b[1;1H❯ first line\r\nsecond line\x1b[0m",
    "box": "\x1b[H\x1b[1;1H❯ \x1b[0m\x1b[2;1H────────\x1b[3;1Hbelow the box",
    "no_prompt": "\x1b[H\x1b[1;1Hjust output\x1b[0m",
    "dim_only": "\x1b[H\x1b[1;1H❯ \x1b[2mplaceholder\x1b[0m",
    "codex": "\x1b[H\x1b[1;1H› \x1b[2msuggestion\x1b[0m",
    "cursor_moves": "\x1b[H\x1b[1;1Habc\x1b[1;3Hx\x1b[5G\x1b[2;1H❯ typed\x1b[0m",
    "empty": "",
}


def main():
    print(json.dumps({
        "rows": {name: {str(r): {str(c): [ch, dim] for c, (ch, dim) in line.items()} for r, line in news.screen_rows(raw).items()}
                 for name, raw in RAWS.items()},
        "typed": {name: news.typed_input(raw) for name, raw in RAWS.items()},
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
