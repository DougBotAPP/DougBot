#!/usr/bin/env bash
# The phone app's JavaScript source maps for a Sentry-compatible server (docs/adr/0104-error-reports.md, addendum of
# 2026-11-29): a release build runs on Hermes, whose crash stacks name an address in `index.ios.bundle`, and only the
# map Expo writes beside the bundle turns that address back into a file and a line.
#
# MIT only, as ADR 0104 §7 requires: `expo export` makes the bundle and its map, and nothing here is `@sentry/cli`
# (FSL-1.1, which `bun run check:licenses` refuses). Upload with whatever the server takes — `sentry-cli debug-files`
# is one way, a plain HTTP PUT to the releases API another — pointing at each `.map` and its `.hbc`.
#
# The release and dist must be the pair the app reports with (`apps/mobile/src/lib/error-reports.ts`): `mobile@0.1.0`
# (`Constants.expoConfig.version`) and the build number (`IOS_BUILD_NUMBER` / `ANDROID_VERSION_CODE`, else the native
# build string), which the script prints below.
#
#   cd apps/mobile && bun run sourcemaps               # ios, both files under ./dist-sourcemaps
#   cd apps/mobile && bun run sourcemaps --android
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
platform="ios"
if [ "${1:-}" = "--android" ]; then
  platform="android"
elif [ -n "${1:-}" ] && [ "${1:-}" != "--ios" ]; then
  echo "usage: bun run sourcemaps [--ios|--android]" >&2
  exit 2
fi
out="${SOURCE_MAPS_DIR:-$here/dist-sourcemaps}"
rm -rf "$out"
mkdir -p "$out"

cd "$here"
# `--source-maps` writes the map beside the bundle; the dir named for the platform is what the server wants them keyed
# under. A production variant, so the map is the one the store's build made.
env CI=1 APP_VARIANT=production bun x expo export --platform "$platform" --source-maps --output-dir "$out"

# What was made, with the pair a report carries: a person uploading by hand has it in one place.
bundle_dir="$out/_expo/static/js/$platform"
echo
echo "source maps in $out:"
ls -la "$bundle_dir"/*.hbc "$bundle_dir"/*.map
echo
echo "upload them under release \"mobile@$(node -p "require('./app.json').expo.version" 2>/dev/null || echo '<version>')\""
echo "and dist \"\${IOS_BUILD_NUMBER:-\${ANDROID_VERSION_CODE:-<build number>}}\" (see apps/mobile/src/lib/error-reports.ts)"
