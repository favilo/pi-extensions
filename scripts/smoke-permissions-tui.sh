#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
command -v agent-tui >/dev/null
command -v jq >/dev/null
scratch=$(mktemp -d)
session=

tui() {
  agent-tui "$@" --session "$session"
}

cleanup() {
  if [[ -n $session ]]; then
    tui kill --yes >/dev/null || true
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$scratch/agent" "$scratch/project"
cat > "$scratch/editor" <<'EOF'
#!/bin/sh
set -eu
printf '# permissions smoke editor\n' >> "$1"
printf 'SMOKE_EDITOR_SAVED\n'
EOF
chmod +x "$scratch/editor"
launch=$(agent-tui run --format json --rows 60 --cwd "$scratch/project" \
  --env "HOME=$scratch" --env "PI_CODING_AGENT_DIR=$scratch/agent" \
  --env PI_OFFLINE=1 --env "VISUAL=$scratch/editor" \
  --env PI_YOLO_MODE=0 --env PI_PERMISSION_YOLO=0 \
  --env PI_TOOL_PERMISSIONS_NATIVE_DISABLE=0 \
  node -- --experimental-import-meta-resolve "$root/node_modules/.bin/pi" \
  --no-session --no-extensions --no-skills \
  --no-prompt-templates --no-themes --model permissions-smoke/fixture \
  -e "$root/scripts/permissions-tui-fixture.ts")
session=$(jq -er '.session_id // .data.session_id' <<< "$launch")

wait_for() {
  if ! tui wait --assert --timeout 5000 "$@"; then
    tui screenshot >&2
    return 1
  fi
}

press() {
  tui press "$1" >/dev/null
  tui screenshot >/dev/null
}

submit() {
  type_text "$1"
  press Enter
}

type_text() {
  tui type "$1" >/dev/null
  tui screenshot >/dev/null
}

assert_preview_copies() {
  local screen
  screen=$(tui screenshot --format json)
  # Pi's Bash card retains its own copy after the permission preview disappears.
  if ! jq -e --argjson expected "$1" \
    '[.screenshot | scan("SMOKE_PREVIEW")] | length == $expected' \
    <<< "$screen" >/dev/null; then
    printf 'Expected %s visible copies of the preview marker\n' "$1" >&2
    jq -r '.screenshot' <<< "$screen" >&2
    return 1
  fi
}

assert_tool_did_not_run() {
  if [[ -e $scratch/project/smoke-tool-ran ]]; then
    printf 'Unexpected execution of the denied fixture tool\n' >&2
    return 1
  fi
}

wait_for 'Rust native registration active.'
wait_for --stable
submit 'Review the fixture command'
wait_for 'Allow bash command?'
wait_for SMOKE_PREVIEW
assert_preview_copies 2
press Ctrl+O
wait_for '13 lines'
assert_preview_copies 1
press Ctrl+O
wait_for --gone '13 lines'
assert_preview_copies 2

press Tab
type_text 'keep the fixture untouched'
press Ctrl+D
wait_for 'User denied bash command. (reason: keep the fixture untouched)'
wait_for --gone 'Allow bash command?'
assert_preview_copies 1
assert_tool_did_not_run
wait_for 'Fixture turn finished'

submit 'Cancel this review'
wait_for 'Allow bash command?'
press Ctrl+G
wait_for 'Operation aborted'
wait_for --gone 'Allow bash command?'
assert_tool_did_not_run

submit 'Review after cancellation'
wait_for 'Allow bash command?'
press Ctrl+D
wait_for --gone 'Allow bash command?'
assert_tool_did_not_run

submit 'Approve the fixture with steering'
wait_for 'Allow bash command?'
press Tab
type_text 'SMOKE_APPROVED_STEERING'
press Ctrl+Y
wait_for 'SMOKE_STEERING_DELIVERED_ONCE'
test -f "$scratch/project/smoke-tool-ran"

submit '/permissions user'
wait_for 'SMOKE_EDITOR_SAVED'
wait_for --gone '/permissions user'
grep -Fx '# permissions smoke editor' "$scratch/agent/permissions.toml"
type_text 'input restored after external editor'
wait_for 'input restored after external editor'
printf 'Permissions TUI smoke passed.\n'
