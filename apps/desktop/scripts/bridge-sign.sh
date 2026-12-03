#!/usr/bin/env bash
# Signs the files the Tauri app's updater installs (docs/adr/doug-0104-desktop-electron.md, "Self-update") with the
# updater key (`TAURI_SIGNING_PRIVATE_KEY`, the same one `native.json` is signed with in ci.yml: the pinned Tauri CLI,
# only here), then checks every `<file>.sig` against the public key built into the installed apps (bridge-sig.ts).
# Without the key: an error when REQUIRE_SIGNING=1 (a release), else a warning and no signatures (a test build).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  if [ "${REQUIRE_SIGNING:-0}" = 1 ]; then
    echo "::error::The TAURI_SIGNING_PRIVATE_KEY secret is missing: installed apps only take an update signed with it"
    exit 1
  fi
  echo "::warning::No TAURI_SIGNING_PRIVATE_KEY: the files for the installed Tauri apps are not signed in this build"
  exit 0
fi
# `signer sign` reads the key from these two names (`tauri build` from the other two).
export TAURI_PRIVATE_KEY="$TAURI_SIGNING_PRIVATE_KEY"
export TAURI_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
for file in "$@"; do
  bunx --bun @tauri-apps/cli@2.5.0 signer sign "$file"
  test -s "$file.sig"
done
bun "$here/bridge-sig.ts" verify "$@"
