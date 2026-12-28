#!/usr/bin/env bash
# The screen harness (harness/README.md): the fixture server on $HARNESS_API (8098) and the app on the web on
# $HARNESS_WEB (8099). `harness/up.sh` starts both (stopping what runs there); `harness/up.sh server` restarts only
# the fixture server. Logs in $HARNESS_LOGS (default: a folder under the system's temp).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
api="${HARNESS_API:-8098}"
web="${HARNESS_WEB:-8099}"
logs="${HARNESS_LOGS:-${TMPDIR:-/tmp}/dougbot-harness-$web}"
# Metro's transform cache lives under the temp folder and keeps EXPO_PUBLIC_API_URL baked in: a second harness on
# other ports sharing it would talk to the first one's fixtures. Each harness gets its own, by its app's port.
cache="${HARNESS_CACHE:-${TMPDIR:-/tmp}/dougbot-harness-cache-$web}"
mkdir -p "$logs" "$cache" "$here/public"
cd "$here"
# Skia's web build loads CanvasKit from the page's root; the file comes from the installed package, never from git.
if [ "${1:-}" != "server" ]; then
  wasm="$here/../../node_modules/canvaskit-wasm/bin/full/canvaskit.wasm"
  [ -f "$wasm" ] || wasm="$(find "$here/../../node_modules" -path '*canvaskit-wasm/bin/full/canvaskit.wasm' -print -quit 2>/dev/null)"
  if [ -n "$wasm" ] && { [ ! -f "$here/public/canvaskit.wasm" ] || [ "$wasm" -nt "$here/public/canvaskit.wasm" ]; }; then
    cp -f "$wasm" "$here/public/canvaskit.wasm"
  fi
fi
fuser -k "$api/tcp" >/dev/null 2>&1 || true
nohup bun harness/server.ts "$api" >"$logs/server.log" 2>&1 &
if [ "${1:-}" != "server" ]; then
  fuser -k "$web/tcp" >/dev/null 2>&1 || true
  # CI mode: no file watching (a busy machine runs out of inotify instances); run this again after editing.
  TMPDIR="$cache" DOUGBOT_HARNESS=1 EXPO_PUBLIC_API_URL="http://localhost:$api" EXPO_NO_TYPESCRIPT_SETUP=1 CI=1 \
    EXPO_NO_TELEMETRY=1 BROWSER=none nohup bun x expo start --web --port "$web" >"$logs/web.log" 2>&1 &
fi
for _ in $(seq 1 100); do
  if curl -fsS "http://localhost:$api/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.05
done
if [ "${1:-}" != "server" ]; then
  for _ in $(seq 1 100); do
    if curl -s -o /dev/null "http://localhost:$web" 2>/dev/null; then
      break
    fi
    sleep 0.05
  done
fi
echo "harness: fixtures on http://localhost:$api, app on http://localhost:$web (logs in $logs)"
