#!/usr/bin/env bash
set -euo pipefail

root=$(pwd)
scratch=$(mktemp -d)
source "$root/scripts/lib/agent-tui.sh"
TUI_WAIT_MS=10000
cleanup() {
  tui_close
  rm -rf "$scratch"
}
trap cleanup EXIT
mkdir -p "$scratch/project" "$scratch/agent"
printf 'before write\n' > "$scratch/project/review-write.txt"
printf 'before edit\n' > "$scratch/project/review-edit.txt"

tui_start --rows 68 --cwd "$scratch/project" \
  --env "HOME=$scratch" --env "PI_CODING_AGENT_DIR=$scratch/agent" \
  --env PI_OFFLINE=1 --env PI_YOLO_MODE=0 --env PI_PERMISSION_YOLO=0 \
  --env PI_TOOL_PERMISSIONS_NATIVE_DISABLE=0 \
  node -- --experimental-import-meta-resolve "$root/node_modules/.bin/pi" \
  --no-session --no-extensions --no-skills --no-prompt-templates --no-themes \
  --model permissions-smoke/fixture \
  -e "$root/extensions/built-in-tool-renderer/index.ts" \
  -e "$root/scripts/permissions-tui-fixture.ts"
active_screen() {
  tui screenshot --format json --strip-ansi |
    jq -r '.screenshot | split("Fixture provider reached") | last'
}
assert_one_copy() {
  local screen marker
  screen=$(active_screen)
  for marker in "$@"; do
    if ! jq -e --arg marker "$marker" '[scan($marker)] | length == 1' \
      <<< "$(jq -Rs . <<< "$screen")" >/dev/null; then
      printf 'Expected one active copy of %s:\n%s\n' "$marker" "$screen" >&2
      return 1
    fi
  done
}
review_then_deny() {
  local request=$1
  local title=$2
  shift 2
  submit "$request"
  wait_for "$title"
  wait_for 'Ctrl+Y allow once'
  assert_one_copy "$@"
  local screen
  screen=$(active_screen)
  if [[ $screen == *'Rule: save the reviewed exact match.'* ||
        $screen == *'Rules are stored under permissions.bash'* ]]; then
    printf 'Unexpected rule explanation in the active prompt:\n%s\n' "$screen" >&2
    return 1
  fi
  if [[ $title == 'Allow edit to '* && $screen == *'Path: review-edit.txt'* ]]; then
    printf 'The edit target should appear only in the title:\n%s\n' "$screen" >&2
    return 1
  fi
  press Ctrl+D
  wait_for --gone "$title"
}

wait_for 'Rust native registration active.'
review_then_deny \
  'fixture-tool write {"path":"review-write.txt","content":"WRITE_HEAD\nWRITE_TAIL\n"}' \
  'Allow write to' WRITE_HEAD WRITE_TAIL
review_then_deny \
  'fixture-tool edit {"path":"review-edit.txt","edits":[{"oldText":"before edit","newText":"EDIT_HEAD\nEDIT_TAIL"}]}' \
  'Allow edit to review-edit.txt?' EDIT_HEAD EDIT_TAIL
review_then_deny \
  'fixture-tool bash {"command":"printf BASH_HEAD\nprintf BASH_TAIL"}' \
  'Allow bash command?' BASH_HEAD BASH_TAIL

submit 'fixture-tool bash {"background":true,"command":"printf BG_HEAD >/dev/null\nprintf BG_MIDDLE >/dev/null\nprintf BG_TAIL > background-proof.txt"}'
wait_for 'Allow bash command?'
wait_for 'Ctrl+Y allow once'
assert_one_copy BG_HEAD BG_MIDDLE BG_TAIL
press Ctrl+O
collapsed=$(active_screen)
if [[ $collapsed == *BG_MIDDLE* ]]; then
  printf 'Expected Pi to collapse the background command:\n%s\n' "$collapsed" >&2
  exit 1
fi
press Ctrl+O
assert_one_copy BG_HEAD BG_MIDDLE BG_TAIL
press Ctrl+Y
wait_for --gone 'Allow bash command?'
wait_for --stable
test -s "$scratch/project/background-proof.txt"
printf '%s\n' 'Active write, edit, foreground Bash, and background Bash show one complete preview.'
