#!/bin/sh
# Start the private, offline Parakeet endpoint used by the Linux desktop.
set -eu
base=$(cd "$(dirname "$0")" && pwd)
umask 077
dir="$HOME/.dougbot-runner/voice"
mkdir -p "$dir"
test ! -L "$dir" && test "$(stat -c '%u:%a' "$dir")" = "$(id -u):700" || {
  echo "Expected a private voice directory owned by this user" >&2
  exit 1
}
if [ "$#" -eq 1 ]; then
  models=$(cd "$1" && pwd)
  (cd "$models" && awk '$3 ~ /^parakeet\// {print $1 "  " $3}' "$base/models.txt" | sha256sum --check --quiet -)
  cd "$base"
  exec python3 -c 'import sys, server; server.MODELS = sys.argv[1]; server.desktop(sys.argv[2])' "$models" "$dir"
fi
docker build -t dougbot-speech-local "$base"
exec docker run --rm --init --network none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,source=$dir,target=/voice" dougbot-speech-local --desktop /voice
