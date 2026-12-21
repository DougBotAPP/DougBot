#!/usr/bin/env bash
set -euo pipefail

version=0.8.19
case "$RUNNER_OS" in
  Windows) name="DougBot_${version}_x64-setup.exe" ;;
  Linux) name="DougBot_${version}_amd64.AppImage" ;;
  *) echo "Unsupported bridge platform: $RUNNER_OS" >&2; exit 1 ;;
esac
installer="$RUNNER_TEMP/$name"
if ! curl -fsSL --retry 3 --retry-all-errors --max-time 180 "https://dougbot.app/api/desktop/download/$version/$name" -o "$installer"; then
  echo "::warning::Could not download $name from dougbot.app. Checking the same pinned installer from the build repository."
  gh release download "dougbot-desktop-v$version" --repo "$GITHUB_REPOSITORY" --pattern "$name" --clobber --output "$installer"
fi
printf 'installer=%s\n' "$installer" >> "$GITHUB_OUTPUT"
