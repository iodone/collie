#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# collie is a program (it runs under bun); without bun the installer itself still installs.
if command -v bun >/dev/null 2>&1; then
  exec bun "$SCRIPT_DIR/bin/collie" install "$@"
fi
exec python3 "$SCRIPT_DIR/bin/collie-install" install "$@"
