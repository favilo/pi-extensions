#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
command -v agent-tui >/dev/null
command -v jq >/dev/null
pi_bin=$(command -v pi)
scratch=$(mktemp -d)
source "$root/scripts/lib/agent-tui.sh"

cleanup() {
  tui_close
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$scratch/agent" "$scratch/project"
jq -n '{
  "tui.input.submit": "ctrl+y", "tui.input.newLine": "enter", "tui.editor.yank": [],
  "app.interrupt": "f12", "app.editor.external": [], "tui.altScreen.searchNext": "enter"
}' > "$scratch/agent/keybindings.json"
TUI_SUBMIT_KEY=Ctrl+Y
cat > "$scratch/editor" <<'EOF'
#!/bin/sh
set -eu
printf '# permissions smoke editor\n' >> "$1"
printf 'SMOKE_EDITOR_SAVED\n'
EOF
chmod +x "$scratch/editor"
tui_start --rows 60 --cwd "$scratch/project" \
  --env "HOME=$scratch" --env "PI_CODING_AGENT_DIR=$scratch/agent" \
  --env PI_OFFLINE=1 --env "VISUAL=$scratch/editor" \
  --env PI_YOLO_MODE=0 --env PI_PERMISSION_YOLO=0 \
  --env PI_TOOL_PERMISSIONS_NATIVE_DISABLE=0 \
  --env "PI_PERMISSION_CONTEXT_PROBE=$scratch/context.json" \
  --env "NODE_OPTIONS=${NODE_OPTIONS:+$NODE_OPTIONS }--experimental-import-meta-resolve" \
  "$pi_bin" -- \
  --no-session --no-extensions --no-skills \
  --no-prompt-templates --no-themes --model permissions-smoke/fixture \
  -e "$root/scripts/permissions-tui-fixture.ts"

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
jq -ce 'select(.mode == "tui" and .hasUI and .hasManagerSessionId and .hasConfirm and .hasCustom)' \
  "$scratch/context.json"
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
press Escape
wait_for 'Allow bash command?'
press F12
wait_for 'Operation aborted'
wait_for --gone 'Allow bash command?'
assert_tool_did_not_run
jq -se '
  [.[] | select(.tool == "bash" and .decision == "cancel") | .reason]
  == ["parent_signal_aborted"]
' "$scratch/.pi/tool-permissions/audit.log" >/dev/null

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

submit 'Deny the context export'
wait_for 'Export subagent result?'
wait_for 'Path: context.json'
wait_for 'Child ID: smoke-child'
press Tab
type_text 'choose another export path'
press Ctrl+D
wait_for 'User denied write. (reason: choose another export path)'
test ! -e "$scratch/project/context.json"
wait_for 'Fixture turn finished'

submit 'Approve the context export'
wait_for 'Export subagent result?'
press Ctrl+Y
wait_for 'SMOKE_EXPORT_WRITTEN'
grep -Fx 'fixture context' "$scratch/project/context.json"
canonical_project=$(cd "$scratch/project" && pwd -P)
jq -se --arg path "$canonical_project/context.json" '
  [.[] | select(.tool == "write" and .path == $path) | [.decision, .steering]]
  == [["deny", "choose another export path"], ["allow_once", null]]
' "$scratch/.pi/tool-permissions/audit.log" >/dev/null

mkdir "$scratch/agent/permissions.toml"
submit 'Deny the policy warning context export'
wait_for 'Permission policy warning'
wait_for 'User permission policy could not be read:'
press Ctrl+D
wait_for 'Tool call blocked because the permission policy could not be read.'
test ! -e "$scratch/project/warning-export.json"
wait_for 'Fixture turn finished'

submit 'Approve the policy warning context export'
wait_for 'Permission policy warning'
press Ctrl+Y
wait_for 'SMOKE_WARNING_EXPORT_WRITTEN'
grep -Fx 'fixture context' "$scratch/project/warning-export.json"

printf 'SMOKE_WARNING_READ_CONTENT\n' > "$scratch/project/warning-read.txt"
printf 'warning-read.txt\n' > "$scratch/project/.aiignore"
submit 'Approve the policy warning read'
wait_for 'Permission policy warning'
wait_for 'User permission policy could not be read:'
press Ctrl+Y
wait_for 'SMOKE_WARNING_READ_SUCCEEDED'

jq -se --arg path "$scratch/agent/permissions.toml" '
  [.[] | select(.tool == "permissions" and .path == $path) | .decision]
  == ["deny_policy_error", "allow_once_policy_warning", "allow_once_policy_warning"]
' "$scratch/.pi/tool-permissions/audit.log" >/dev/null
rmdir "$scratch/agent/permissions.toml"

printf '[z-a]\n' > "$scratch/project/.aiignore"
submit 'Deny the path warning read'
wait_for 'Permission file needs attention'
wait_for 'This does not save a rule.'
press Tab
type_text 'fix the ignore file first'
press Ctrl+D
wait_for 'User denied read. (reason: fix the ignore file first)'
jq -se --arg path "$canonical_project/warning-read.txt" '
  [.[] | select(.tool == "read" and .path == $path) | [.decision, .steering]]
  == [["deny", "fix the ignore file first"]]
' "$scratch/.pi/tool-permissions/audit.log" >/dev/null

rm -- "$scratch/project/.aiignore"
printf 'SMOKE_EXTERNAL_READ_CONTENT\n' > "$scratch/external-read.txt"
submit 'Approve the external read'
wait_for 'Allow external read path?'
wait_for 'Rules are stored under permissions.read'
press Ctrl+Y
wait_for 'SMOKE_EXTERNAL_READ_SUCCEEDED'
canonical_scratch=$(cd "$scratch" && pwd -P)
jq -se --arg path "$canonical_scratch/external-read.txt" '
  [.[] | select(.tool == "read" and .path == $path) | .decision] == ["allow_once"]
' "$scratch/.pi/tool-permissions/audit.log" >/dev/null

submit '/permissions user'
wait_for 'SMOKE_EDITOR_SAVED'
wait_for --gone '/permissions user'
grep -Fx '# permissions smoke editor' "$scratch/agent/permissions.toml"
type_text 'input restored after external editor'
wait_for 'input restored after external editor'
printf 'Permissions TUI smoke passed.\n'
