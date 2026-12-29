#!/bin/sh
# Xcode Cloud, after it clones the repo and before it builds (apps/mobile/README.md, "iOS on Xcode Cloud"): the
# Expo app commits no native project, so this makes it here: bun and node, the dependencies, `expo prebuild` (through
# scripts/prebuild-ios.sh, which keeps this folder aside meanwhile; never `--clean`: it would delete it) and CocoaPods. Xcode Cloud then builds, tests or archives
# `apps/mobile/ios/DougBot.xcworkspace` as its workflow says.
#
# Environment variables, set in the workflow (App Store Connect › Xcode Cloud › the workflow › Environment):
#   APPLE_TEAM_ID          the team that signs the app and its extensions
#   IOS_BUILD_NUMBER_BASE  added to Xcode Cloud's own build number, so builds come after the ones sent from EAS
#   DOUGBOT_PRANCHA=1      only for a workflow that runs the board (sample screens, no account) on simulators
#   DOUGBOT_APPLE_TARGETS=1 the lock screen's Live Activity, the Dynamic Island and the notification buttons
#                          (docs/adr/doug-0021-lock-screen.md): needs app.dougbot.live and app.dougbot.notice at Apple
set -eu

cd "$CI_PRIMARY_REPOSITORY_PATH"

# Node 24 (Expo SDK 58 wants 22.13 or later) and CocoaPods from Homebrew; bun at the version package.json names.
export HOMEBREW_NO_AUTO_UPDATE=1
export HOMEBREW_NO_INSTALL_CLEANUP=1
export HOMEBREW_NO_ENV_HINTS=1
export PATH="/usr/local/opt/node@24/bin:/opt/homebrew/opt/node@24/bin:$PATH"

BREW_PKGS=""
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)" -lt 24 ]; then
  BREW_PKGS="$BREW_PKGS node@24"
fi
if ! command -v pod >/dev/null 2>&1; then
  BREW_PKGS="$BREW_PKGS cocoapods"
fi
if [ -n "$BREW_PKGS" ]; then
  # shellcheck disable=SC2086
  brew install $BREW_PKGS
fi
export PATH="/usr/local/opt/node@24/bin:/opt/homebrew/opt/node@24/bin:$PATH"

BUN_VERSION=$(node -p "require('./package.json').packageManager.split('@')[1]")
export PATH="$HOME/.bun/bin:$PATH"
if ! command -v bun >/dev/null 2>&1 || [ "$(bun --version 2>/dev/null || echo '')" != "$BUN_VERSION" ]; then
  curl -fsSL https://bun.sh/install | bash -s "bun-v$BUN_VERSION"
fi

bun install --frozen-lockfile

export APP_VARIANT="${APP_VARIANT:-production}"
export IOS_BUILD_NUMBER=$(( ${IOS_BUILD_NUMBER_BASE:-0} + ${CI_BUILD_NUMBER:-0} ))
echo "DougBot build $IOS_BUILD_NUMBER ($APP_VARIANT)"

cd apps/mobile
sh scripts/prebuild-ios.sh
cd ios
if [ -f Podfile.lock ]; then
  pod install --deployment
else
  pod install
fi
