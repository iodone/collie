#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# collie and its installer are programs: they run under bun.
command -v bun >/dev/null 2>&1 || { echo "bun is required to install collie" >&2; exit 1; }
exec bun "$SCRIPT_DIR/bin/collie" service install "$@"
