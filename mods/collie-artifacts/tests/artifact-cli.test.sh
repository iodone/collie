#!/bin/sh
# collie-artifact CLI: publish/list/show/export/rm, explicit task binding, and the single collie store.
# Runs entirely under a temporary HOME; no Shepherdr artifacts mod and no herdr-app state needed.
set -eu

HERE=$(cd "$(dirname "$0")/.." && pwd)
CLI="bun $HERE/../../bin/collie artifact"
TMP=$(mktemp -d)
export HOME="$TMP/home"
export COLLIE_STATE_DIR="$TMP/state"
unset COLLIE_ARTIFACTS_HOME || true
mkdir -p "$HOME" "$COLLIE_STATE_DIR"
PROJECT=$(cd "$HERE/../.." && pwd)
SERVICE_PID=""
cleanup() {
  if [ -n "$SERVICE_PID" ]; then kill "$SERVICE_PID" 2>/dev/null || true; fi
  rm -rf "$TMP"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
# A JSON answer on stdin, one field out: `json <expression over d>`.
json() { bun --eval 'const d = JSON.parse(await Bun.stdin.text()); console.log(eval(process.argv[1]));' "$1"; }

# The one HTTP API on a free port; the CLI finds it through api.json, which the service writes
# once it listens — the way the service itself does.
bun --eval "import { CollieService } from '$PROJECT/service/main.ts'; import { startApiServer } from '$PROJECT/service/answer-server.ts'; import { writeFileSync } from 'node:fs'; const ruleset = await Bun.file('$PROJECT/protocol/fixtures/ruleset.json').json(); const service = new CollieService({ stateDir: '$COLLIE_STATE_DIR', ruleset, configDir: '$TMP/config', workspaces: {} }); const api = startApiServer(service, 0, '127.0.0.1'); api.once('listening', () => writeFileSync('$COLLIE_STATE_DIR/api.json', JSON.stringify({ host: '127.0.0.1', port: api.address().port, state_dir: '$COLLIE_STATE_DIR' }))); setInterval(() => {}, 1000);" &
SERVICE_PID=$!
for _ in $(seq 1 50); do [ -f "$COLLIE_STATE_DIR/api.json" ] && break; sleep 0.1; done
[ -f "$COLLIE_STATE_DIR/api.json" ] || fail "service did not start"

# ---- a recipe folder ---------------------------------------------------------------------
WORK="$TMP/work"
mkdir -p "$WORK/report"
cat > "$WORK/report/recipe.json" <<'JSON'
{"recipe": 1, "blocks": [
  {"type": "text", "md": "**92%** of lines are covered."},
  {"type": "table", "columns": ["Package", "Coverage"], "rows": [["api", "88%"], ["web", "95%"]]},
  {"type": "image", "src": "pic.svg", "caption": "A picture beside recipe.json"}
]}
JSON
cat > "$WORK/report/pic.svg" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#2f81f7"/></svg>
SVG

# ---- the guide needs no store --------------------------------------------------------------
test -n "$($CLI guide)" || fail "guide"

# ---- publish (belongs to the folder it runs in, like a task) --------------------------------
cd "$WORK"
ID=$($CLI publish ./report --title "Coverage by package" --json | json 'd["id"]')
test -n "$ID" || fail "publish returned no id"
LIST=$($CLI list --json)
test "$(printf '%s' "$LIST" | json 'd["artifacts"].length')" = "1" || fail "list: $LIST"
test "$(printf '%s' "$LIST" | json 'd["artifacts"][0]["id"]')" = "$ID" || fail "list id"
# A list says which project's artifacts these are, and nothing about where they are kept.
test "$(printf '%s' "$LIST" | json 'd["name"]')" = "work" || fail "list project: $LIST"
case "$LIST" in *'"store"'*|*'"slug"'*|*'"files"'*) fail "list names its storage: $LIST" ;; esac

# ---- show ---------------------------------------------------------------------------------
SHOW=$($CLI show "$ID" --json)
test "$(printf '%s' "$SHOW" | json 'd["version"]')" = "1" || fail "show: $SHOW"
test "$(printf '%s' "$SHOW" | json 'd["title"]')" = "Coverage by package" || fail "show title"

# ---- export: copies the version's files, changes nothing ------------------------------------
OUT=$($CLI export "$ID" --out "$TMP/out" --json | json 'd["path"]')
test "$OUT" = "$TMP/out/$ID-v1" || fail "export path: $OUT"
test -f "$OUT/recipe.json" || fail "export recipe.json"
test -f "$OUT/pic.svg" || fail "export pic.svg"
test -f "$HOME/.local/share/collie/artifacts/files/$ID/v1/recipe.json" || fail "export moved the store"

# ---- a second version, and an older one exported --------------------------------------------
cat > report/recipe.json <<'JSON'
{"recipe": 1, "blocks": [{"type": "text", "md": "Now **95%**."}]}
JSON
$CLI update "$ID" ./report --note "adds a line" --json >/dev/null
$CLI export "$ID" --version 1 --out "$TMP/out-old" >/dev/null
test -f "$TMP/out-old/$ID-v1/recipe.json" || fail "older export"

# ---- remove --------------------------------------------------------------------------------
$CLI remove "$ID" --json >/dev/null
test "$($CLI list --json | json 'd["artifacts"].length')" = "0" || fail "remove left it listed"
test ! -d "$HOME/.local/share/collie/artifacts/files/$ID" || fail "remove left files"

# ---- explicit task binding, proof ordering, and live-driver Mark up routing -------------------
# The list this machine's service reads: its task store is the state database, so the list goes in
# there (an older Collie's list file would be imported on the next start, not under a running one).
# Its key is what a terminal carries as herdr.task.
SLUG=$(bun --eval "
import { openStateDb } from '$PROJECT/plugins/state/db.ts';
import { storePath, storeRoot } from '$PROJECT/plugins/task/store.ts';
import { seedList } from '$PROJECT/test/support/store.ts';
const db = openStateDb('$COLLIE_STATE_DIR');
const root = storeRoot(undefined, db);
const folder = '$(cd "$WORK" && pwd -P)';
seedList(root, folder, {
  prefix: 'COLL', tasks: [{ id: 42, title: 'Bind artifacts', agents: [
    { address: 't88', role: 'worker' },
    { address: 't90', role: 'reviewer' },
    { address: 't91', role: 'verifier' },
    { address: 't92', role: 'helper' },
  ] }],
});
console.log(storePath(root, folder).slug);
db.close();
")
mkdir -p "$TMP/bin"
cat > "$TMP/bin/hc" <<'SH'
#!/bin/sh
case "$1" in
  ls) printf '%s\n' "$HC_LIVE" ;;
  get) printf '{}\n' ;;
  send) printf '%s\n' "$2" > "$HC_CAPTURE" ;;
esac
SH
chmod +x "$TMP/bin/hc"
export PATH="$TMP/bin:$PATH"
export HC_CAPTURE="$TMP/note-target"
export HC_LIVE='{"terminals":[{"address":"t88","state":"live"},{"address":"t90","state":"live"},{"address":"t91","state":"live"},{"address":"t92","state":"live"}]}'
TASK_SHOW=$(HC_TERMINAL_ID=t90 $CLI publish ./report --title "Task proof" --task COLL-42 --json)
TASK_ID=$(printf '%s' "$TASK_SHOW" | json 'd["id"]')
test "$(printf '%s' "$TASK_SHOW" | json 'd["task"]')" = "COLL-42" || fail "publish --task binding"
test "$(printf '%s' "$TASK_SHOW" | json 'd["publisher"]')" = "t90" || fail "publisher"
PROOF_SHOW=$(HERDR_BROWSER_TASK="$SLUG#42" $CLI publish ./report --title "Accepted proof" --json)
test "$(printf '%s' "$PROOF_SHOW" | json 'd["task"]')" = "COLL-42" || fail "current task store ref lookup"
PROOF_ID=$(printf '%s' "$PROOF_SHOW" | json 'd["id"]')
NOTE=$($CLI note "$TASK_ID" --text "Driver only" --json)
test "$(printf '%s' "$NOTE" | json 'd["to"]')" = "t88" || fail "markup did not choose driver: $NOTE"
test "$(cat "$HC_CAPTURE")" = "t88" || fail "markup sent to helper"
export HC_LIVE='{"terminals":[{"address":"t88","state":"live"}]}'
test "$($CLI note "$TASK_ID" --text "Publisher ended" --json | json 'd["to"]')" = "t88" || fail "ended publisher did not fall back to driver"
export HC_LIVE='{"terminals":[{"address":"t90","state":"live"},{"address":"t91","state":"live"},{"address":"t92","state":"live"}]}'
if $CLI note "$TASK_ID" --text "No driver" --json >/dev/null 2>&1; then fail "markup fell back to helper"; fi
TASK_ID="$TASK_ID" PROOF_ID="$PROOF_ID" node --input-type=module - "$HERE" <<'JS'
import { pathToFileURL } from "node:url";
const { taskArtifacts } = await import(pathToFileURL(`${process.argv[2]}/core/task-artifacts.js`));
const task = { ref: "COLL-42", folder: "/repo", machine: "vm", proof: { id: process.env.PROOF_ID, title: "Proof" } };
const at = (id, extra = {}) => ({ id, folder: "/repo", machine: "vm", at: 1, ...extra });
const ids = taskArtifacts([
  at(process.env.TASK_ID, { task: "COLL-42", at: 2 }),
  at(process.env.PROOF_ID, { task: "COLL-42", at: 0 }),
  at("same-publisher", { versions: [{ publisher: "t90" }], at: 9 }),
  at("wrong-folder", { task: "COLL-42", folder: "/other" }),
  at("wrong-machine", { task: "COLL-42", machine: "other" }),
], task);
if (JSON.stringify(ids) !== JSON.stringify([process.env.PROOF_ID, process.env.TASK_ID])) {
  throw new Error(`explicit artifact binding failed: ${JSON.stringify(ids)}`);
}
JS

# ---- $COLLIE_ARTIFACTS_HOME picks the store --------------------------------------------------
cd "$WORK"
ELSEWHERE=$(COLLIE_ARTIFACTS_HOME="$TMP/custom-store" $CLI publish ./report --title "Elsewhere" --json | json 'd["id"]')
test -d "$TMP/custom-store/files" || fail "COLLIE_ARTIFACTS_HOME store missing"
# Its files are in that store; its list is in the state database, and the store picks it up again.
test -n "$(ls "$TMP/custom-store/files/$ELSEWHERE" 2>/dev/null)" || fail "COLLIE_ARTIFACTS_HOME files missing"
test "$(COLLIE_ARTIFACTS_HOME="$TMP/custom-store" $CLI list --json | json 'd["artifacts"].length')" = "1" || fail "COLLIE_ARTIFACTS_HOME list missing"

# ---- no writes under ~/.herdr ---------------------------------------------------------------
test ! -e "$HOME/.herdr" || fail "wrote ~/.herdr without a legacy store"

echo "ok: collie artifact publish/list/show/export/remove, collie store"
