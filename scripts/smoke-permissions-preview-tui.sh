#!/usr/bin/env bash
set -euo pipefail

root=$(pwd)
pi_bin=$(command -v pi)
scratch=$(mktemp -d)
source "$root/scripts/lib/agent-tui.sh"
TUI_WAIT_MS=10000
cleanup() {
  tui_close
  rm -rf "$scratch"
}
trap cleanup EXIT
mkdir -p "$scratch/project" "$scratch/agent"
jq -n '{"tui.input.submit": "ctrl+y", "tui.input.newLine": "enter", "tui.editor.yank": []}' \
  > "$scratch/agent/keybindings.json"
TUI_SUBMIT_KEY=Ctrl+Y
node --input-type=module - "$scratch/agent" "$scratch/project" <<'TRUST'
import { realpathSync } from 'node:fs';
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent';
const [, , agentDir, project] = process.argv;
new ProjectTrustStore(agentDir).set(realpathSync(project), true);
TRUST
printf 'before write\n' > "$scratch/project/review-write.txt"
printf 'before edit\n' > "$scratch/project/review-edit.txt"
editor="$scratch/edit-custom-rule"
tee "$editor" >/dev/null <<'EDITOR'
#!/usr/bin/env bash
set -euo pipefail
jq -Rse 'split("\n") | map(select(startswith("{")) | fromjson) == [{query:"(?!)"}]' "$1" >/dev/null
if [[ -e $HOME/project/.pi/permissions.toml ]]; then
  jq -Rse 'split("\n") | index("# Scope: user") != null' "$1" >/dev/null
  printf '%s\n' '{"query":"^fixture-user$"}' > "$1"
else
  jq -Rse 'split("\n") | index("# Scope: repo") != null' "$1" >/dev/null
  printf '%s\n' '{"query":"^fixture-safe$"}' > "$1"
fi
EDITOR
chmod +x "$editor"

tui_start --rows "${PERMISSIONS_SMOKE_ROWS:-68}" --cols "${PERMISSIONS_SMOKE_COLS:-120}" --cwd "$scratch/project" \
  --env "HOME=$scratch" --env "PI_CODING_AGENT_DIR=$scratch/agent" \
  --env "VISUAL=$editor" \
  --env PI_OFFLINE=1 --env PI_YOLO_MODE=0 --env PI_PERMISSION_YOLO=0 \
  --env PI_TOOL_PERMISSIONS_NATIVE_DISABLE=0 \
  --env "NODE_OPTIONS=${NODE_OPTIONS:+$NODE_OPTIONS }--experimental-import-meta-resolve" \
  "$pi_bin" -- \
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
  if [[ $title == 'Allow write to' ]]; then
    local prompt=${screen##*'Allow write to'}
    local reference
    reference=$(jq -Rrs '[scan("Tool call: \"smoke-[0-9]+\"")] | first // ""' <<< "$prompt")
    if [[ -z $reference ]] || ! jq -Rse --arg reference "$reference" \
      'split($reference) | length == 3' <<< "$screen" >/dev/null; then
      printf 'The write prompt and its preview must share an exact call reference:\n%s\n' "$screen" >&2
      return 1
    fi
  fi
  if [[ $title == 'Allow edit to '* && $screen == *'Path: review-edit.txt'* ]]; then
    printf 'The edit target should appear only in the title:\n%s\n' "$screen" >&2
    return 1
  fi
  press Ctrl+D
  wait_for --gone "$title"
  wait_for --stable
}

wait_for 'Rust native registration active.'
wait_for --stable
if [[ ${PERMISSIONS_QUEUED_BASH_ONLY:-0} == 1 ]]; then
  submit 'fixture-queued-bash'
  wait_for 'Allow bash command?'
  wait_for 'QUEUE_SECOND_HEAD'
  wait_for --stable
  first_screen=$(active_screen)
  first_prompt=${first_screen##*'Allow bash command?'}
  first_pin=${first_screen##*'Awaiting permission'}
  first_pin=${first_pin%%'Allow bash command?'*}
  if [[ $first_screen != *QUEUE_SECOND_HEAD* || $first_screen == *'User denied bash command.'* ||
        $first_screen != *'Awaiting permission'* || $first_pin != *QUEUE_FIRST_TAIL* ||
        $first_pin == *QUEUE_SECOND_TAIL* || $first_prompt == *QUEUE_FIRST_TAIL* ||
        $first_prompt == *QUEUE_SECOND_TAIL* ||
        ! $first_prompt =~ Tool\ call:\ \"smoke-[0-9]+\" ]]; then
    printf 'The active first command must be pinned separately above its approval controls:\n%s\n' "$first_screen" >&2
    exit 1
  fi
  printf 'Both calls, before any approval or denial:\n%s\n' "$first_screen"
  press Ctrl+D
  wait_for 'QUEUE_SECOND_TAIL'
  wait_for --stable
  second_screen=$(active_screen)
  if [[ $second_screen != *QUEUE_FIRST_HEAD* || $second_screen != *QUEUE_SECOND_HEAD* ||
        $second_screen != *'Allow bash command?'* ]]; then
    printf 'Expected both Bash cards and a pending second approval in one frame:\n%s\n' "$second_screen" >&2
    exit 1
  fi
  second_prompt=${second_screen##*'Allow bash command?'}
  second_pin=${second_screen##*'Awaiting permission'}
  second_pin=${second_pin%%'Allow bash command?'*}
  if [[ $second_pin != *QUEUE_SECOND_TAIL* || $second_pin == *QUEUE_FIRST_TAIL* ||
        $second_prompt == *QUEUE_SECOND_TAIL* ||
        ! $second_prompt =~ Tool\ call:\ \"smoke-[0-9]+-second\" ]]; then
    printf 'Both calls are visible, but the second prompt does not identify its command:\n%s\n' "$second_screen" >&2
    exit 1
  fi
  assert_one_copy QUEUE_SECOND_TAIL
  press Ctrl+D
  wait_for --gone 'Allow bash command?'
  wait_for --gone 'Awaiting permission'
  wait_for '$ printf QUEUE_SECOND_HEAD'
  printf '%s\n' 'Queued Bash cards are pinned during review and restored afterward.'
  exit 0
fi
if [[ ${PERMISSIONS_LONG_BASH_ONLY:-0} == 1 ]]; then
  submit 'fixture-long-bash-review'
  wait_for 'Allow bash command?'
  wait_for --stable
  long_screen=$(active_screen)
  long_prompt=${long_screen##*'Allow bash command?'}
  if [[ $long_screen != *LONG_REVIEW_48* || $long_prompt == *LONG_REVIEW_* ||
        $long_prompt != *'Ctrl+Y allow once'* ]]; then
    printf 'The long card must show its end above a compact approval panel:\n%s\n' "$long_screen" >&2
    exit 1
  fi
  if (( ${PERMISSIONS_SMOKE_ROWS:-68} >= 75 )); then
    if [[ $long_screen != *LONG_REVIEW_01* || $long_screen != *'Active review — Awaiting permission'* ]]; then
      printf 'With room to display it, the card must show the complete command and its heading:\n%s\n' "$long_screen" >&2
      exit 1
    fi
  else
    # These are Pi's fullscreen transcript scroll keys, not review input.
    press PageUp
    wait_for 'LONG_REVIEW_12'
    wait_for 'Ctrl+Y allow once'
    press PageDown
    wait_for 'LONG_REVIEW_48'
  fi
  press Ctrl+O
  wait_for '48 lines'
  wait_for 'Active review — Awaiting permission'
  wait_for --gone 'LONG_REVIEW_48'
  press Ctrl+O
  wait_for 'LONG_REVIEW_48'
  press Ctrl+D
  wait_for --gone 'Allow bash command?'
  wait_for --gone 'Active review — Awaiting permission'
  printf '%s\n' 'The complete long Bash card uses normal transcript scrolling and keeps the approval panel compact.'
  exit 0
fi
review_then_deny \
  'fixture-tool write {"path":"review-write.txt","content":"WRITE_HEAD\nWRITE_TAIL\n"}' \
  'Allow write to' WRITE_HEAD WRITE_TAIL
review_then_deny \
  'fixture-tool edit {"path":"review-edit.txt","edits":[{"oldText":"before edit","newText":"EDIT_HEAD\nEDIT_TAIL"}]}' \
  'Allow edit to review-edit.txt?' EDIT_HEAD EDIT_TAIL
review_then_deny \
  'fixture-tool bash {"command":"printf BASH_HEAD\nprintf BASH_TAIL"}' \
  'Allow bash command?' BASH_HEAD BASH_TAIL

submit 'fixture-tool permission_smoke_custom {"query":"fixture-safe"}'
wait_for 'Allow permission_smoke_custom?'
custom_screen=$(active_screen)
if [[ $custom_screen == *'allow+save'* ]]; then
  printf 'Custom rules must require editing:\n%s\n' "$custom_screen" >&2
  exit 1
fi
press Ctrl+E
wait_for 'CUSTOM_SMOKE_EXECUTED'
wait_for --stable
if [[ ! -s $scratch/project/.pi/permissions.toml || -e $scratch/agent/permissions.toml ]]; then
  printf '%s\n' 'Ctrl+E must save only to repo policy.' >&2
  exit 1
fi
cp "$scratch/project/.pi/permissions.toml" "$scratch/repo-policy-before-user-edit"

submit 'fixture-tool permission_smoke_custom {"query":"fixture-user"}'
wait_for 'Allow permission_smoke_custom?'
active_screen
# The named-key parser rejects Ctrl+Shift+E. Send the CSI-u sequence for
# lowercase e (101), with Ctrl+Shift modifiers (6), through the same PTY.
type_text $'\e[101;6u'
wait_for --gone 'Allow permission_smoke_custom?'
wait_for --stable
if [[ ! -s $scratch/agent/permissions.toml ]]; then
  printf '%s\n' 'Ctrl+Shift+E must save to user policy.' >&2
  exit 1
fi
cmp "$scratch/repo-policy-before-user-edit" "$scratch/project/.pi/permissions.toml"

submit 'fixture-tool permission_smoke_custom {"query":"fixture-safe"}'
wait_for --stable
jq -es '[.[] | select(.tool == "permission_smoke_custom" and .decision == "allow_pattern")] | length == 3' \
  "$scratch"/.pi/tool-permissions/audit-????-??-??.log >/dev/null

submit 'fixture-tool permission_smoke_custom {"query":"fixture-other"}'
wait_for 'Ctrl+E edit repo rule'
wait_for 'Ctrl+Shift+E edit user rule'
active_screen
press Ctrl+D
wait_for 'User denied permission_smoke_custom.'
wait_for --stable
printf '%s\n' 'Ctrl+E and Ctrl+Shift+E edit separate repo and user rules.'

repo_policy="$scratch/project/.pi/permissions.toml"
user_policy="$scratch/agent/permissions.toml"

# Plain Ctrl+A is the control case: only the repo policy should change.
cp "$repo_policy" "$scratch/repo-before-save"
cp "$user_policy" "$scratch/user-before-save"
submit 'fixture-tool bash {"command":"printf QUICK_SAVE_REPO"}'
wait_for 'Allow bash command?'
active_screen
press Ctrl+A
wait_for --gone 'Allow bash command?'
wait_for --stable
cmp "$scratch/user-before-save" "$user_policy"
if cmp -s "$scratch/repo-before-save" "$repo_policy"; then
  printf '%s\n' 'Ctrl+A did not update repo policy.' >&2
  exit 1
fi

assert_user_save() {
  cmp "$scratch/repo-before-save" "$repo_policy"
  if cmp -s "$scratch/user-before-save" "$user_policy"; then
    printf '%s\n' 'Ctrl+Shift+A did not update user policy.' >&2
    return 1
  fi
}

cp "$repo_policy" "$scratch/repo-before-save"
cp "$user_policy" "$scratch/user-before-save"
submit 'fixture-tool bash {"command":"printf QUICK_SAVE_USER"}'
wait_for 'Allow bash command?'
active_screen
# CSI-u lowercase a (97) with Ctrl+Shift (6), as for the edit chord above.
type_text $'\e[97;6u'
wait_for --gone 'Allow bash command?'
wait_for --stable
assert_user_save

cp "$user_policy" "$scratch/user-before-save"
submit 'fixture-tool bash {"command":"printf STEER_SAVE_USER"}'
wait_for 'Allow bash command?'
press Tab
type_text 'scope test steering'
wait_for 'user-save+steer'
active_screen
type_text $'\e[97;6u'
wait_for --gone 'Allow bash command?'
wait_for --stable
assert_user_save

cp "$user_policy" "$scratch/user-before-save"
submit 'fixture-tool bash {"command":"printf SUBCOMMAND_SAVE_FIRST\nprintf SUBCOMMAND_SAVE_LAST"}'
wait_for 'Allow bash command?'
press Ctrl+S
wait_for 'Subcommand Rule Saving Mode:'
active_screen
type_text $'\e[97;6u'
wait_for 'Saved user permission rules for 2 subcommand(s).'
wait_for 'Allow bash command?'
assert_user_save
active_screen
press Ctrl+D
wait_for --gone 'Allow bash command?'
wait_for --stable

jq -es '
  [.[] | select(.decision == "allow_pattern" and (.command // "" | test("^(printf QUICK_SAVE_|printf STEER_SAVE_USER$)"))) | [.scope, .steering]]
  == [["project", null], ["user", null], ["user", "scope test steering"]]
' "$scratch"/.pi/tool-permissions/audit-????-??-??.log >/dev/null
printf '%s\n' 'Ctrl+A saves repo policy; Ctrl+Shift+A saves user policy in all three prompt modes.'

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
wait_for 'completed with status completed'
wait_for --stable
wait_for --gone 'Allow bash command?'
wait_for --gone 'Active review — Awaiting permission'
test -s "$scratch/project/background-proof.txt"
printf '%s\n' 'Active write, edit, foreground Bash, and background Bash show one complete preview.'

