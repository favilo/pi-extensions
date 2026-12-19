#!/usr/bin/env bash
set -euo pipefail

root=$(pwd -P)
scratch=$(mktemp -d)
overlay=
cleanup() {
  if [[ -n $overlay ]]; then rm -rf "$overlay"; fi
  rm -rf "$scratch"
}
trap cleanup EXIT

# Use the same full configured package and extension set as `just pi`.
overlay=$(PI_EXTENSIONS_PREPARE_ONLY=1 bash scripts/pi-workspace.sh)
# Leave the real credentials out and default this session to the fixture model.
rm -f "$overlay/auth.json"
settings=$(mktemp "$overlay/settings.json.XXXXXX")
jq '.defaultProvider = "pi-smoke" | .defaultModel = "fixture" | del(.enabledModels)' \
  "$overlay/settings.json" > "$settings"
mv "$settings" "$overlay/settings.json"
# Keep ordinary permission and model edits within this overlay.
for file in keybindings.json models.json models-store.json permissions.toml trust.json; do
  if [[ -L $overlay/$file && -f $overlay/$file ]]; then
    cp "$overlay/$file" "$scratch/$file"
    rm "$overlay/$file"
    mv "$scratch/$file" "$overlay/$file"
  fi
done
mkdir -p "$scratch/project"
printf 'before write\n' > "$scratch/project/write-demo.txt"
printf 'before edit\n' > "$scratch/project/edit-demo.txt"

cd "$scratch/project"
NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--experimental-import-meta-resolve" \
  PI_CODING_AGENT_DIR="$overlay" PI_OFFLINE=1 PI_SMOKE_USE_CONFIGURED_EXTENSIONS=1 \
  PI_YOLO_MODE=0 PI_PERMISSION_YOLO=0 PI_TOOL_PERMISSIONS_NATIVE_DISABLE=0 \
  pi \
  --offline --no-session --model pi-smoke/fixture \
  -e "$root/scripts/permissions-tui-fixture.ts"
