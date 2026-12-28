#!/usr/bin/env bash
set -euo pipefail

version=0.8.40
directory="${RUNNER_TEMP:?}/dougbot-handoff"
base="https://github.com/${GITHUB_REPOSITORY:?}/releases/download/dougbot-desktop-v$version"
mkdir -p "$directory"
checksum=(sha256sum)
if ! command -v sha256sum >/dev/null; then checksum=(shasum -a 256); fi
names=()
files=()
digests=()
for suffix in "$@"; do
  name="DougBot_${version}_$suffix"
  case "$suffix" in
    amd64.AppImage) digest=3fe93ff1d914114e512983ca9b5284bad199ddf37d5f10951f4eed2a083241c1 ;;
    arm64.AppImage) digest=626857a82531800c477980949bc0dca6055d6af4e30713021f14cb7c23d106a3 ;;
    arm64-setup.exe) digest=d9e1ff351dde647f339bd2b5f5f5347557597be5dd1999147a7e85b6147697ea ;;
    x64-setup.exe) digest=04e0141da63bc8277f16b6772ba949daf91b1d27805d052f6a0fb8d64c553a0d ;;
    arm64.app.tar.gz) digest=6e6ee3238ab24c2800cebe3cd53b7ee35d36a3286b09f3e95e3dd747907228f3 ;;
    x64.app.tar.gz) digest=377bc7c142ac93ac0ade9e8f3712c648781c1d64bacd18cdf4d36c1c04f6ee7e ;;
    *) exit 1 ;;
  esac
  names+=("$name")
  files+=("$directory/$name")
  digests+=("$digest")
done
((${#names[@]} > 0)) || exit 0

# Download every artifact and signature in parallel, then batch checksum and minisign verification.
pids=()
for i in "${!names[@]}"; do
  curl -fsSL --retry 3 --retry-all-errors --max-time 240 "$base/${names[$i]}" -o "${files[$i]}" &
  pids+=("$!")
  curl -fsSL --retry 3 --retry-all-errors --max-time 30 "$base/${names[$i]}.sig" -o "${files[$i]}.sig" &
  pids+=("$!")
done
rc=0
for pid in "${pids[@]}"; do
  wait "$pid" || rc=1
done
((rc == 0)) || exit 1

manifest=""
for i in "${!names[@]}"; do
  manifest+="${digests[$i]}  ${names[$i]}"$'\n'
done
(cd "$directory" && printf '%s' "$manifest" | "${checksum[@]}" -c -)
bun apps/desktop/scripts/bridge-sig.ts verify "${files[@]}"
