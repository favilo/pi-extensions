# shellcheck shell=bash
# Source from a Bash UI test. The caller owns its scratch files and EXIT trap.
# TUI_SUBMIT_KEY defaults to Enter; use Ctrl+Y for a session configured that way.
# TUI_WAIT_MS optionally overrides the default assertion timeout.

tui_start() {
  local launch
  launch=$(agent-tui run --format json "$@") || return
  TUI_SESSION=$(jq -er '.session_id // .data.session_id' <<< "$launch")
}

tui() {
  agent-tui "$@" --session "${TUI_SESSION:?Call tui_start or set TUI_SESSION first}"
}

tui_close() {
  if [[ -n ${TUI_SESSION:-} ]]; then
    tui kill --yes >/dev/null || true
    unset TUI_SESSION
  fi
}

wait_for() {
  if ! tui wait --assert --timeout "${TUI_WAIT_MS:-5000}" "$@"; then
    tui screenshot >&2
    return 1
  fi
}

press() {
  tui press "$1" >/dev/null
  tui screenshot >/dev/null
}

type_text() {
  tui type "$1" >/dev/null
  tui screenshot >/dev/null
}

submit() {
  type_text "$1"
  press "${TUI_SUBMIT_KEY:-Enter}"
}
