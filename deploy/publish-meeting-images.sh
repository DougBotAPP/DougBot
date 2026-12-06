#!/usr/bin/env bash
# Publishes the meeting bot's two images (docs/adr/doug-0126-meeting-bot.md), ghcr.io/dougbotapp/meeting-bot and
# ghcr.io/dougbotapp/meeting-egress, for amd64 and arm64 at once, from the checkout this script is in, tagged
# doug-<commit> and latest: the ones the compose file's `meetings` profile pulls. dougbot.app's update runs it beside
# deploy/publish-image.sh, so a server that turns the profile on finds them.
#   deploy/publish-meeting-images.sh [--dry-run]    --dry-run builds every platform and pushes nothing
#
# Same builder and emulation as deploy/publish-image.sh (a docker-container buildx builder, qemu-user-static for the
# other platform). Docker must already be signed in to ghcr.io with a token that writes the packages.
#
# PREFIX (ghcr.io/dougbotapp) and PLATFORMS (linux/amd64,linux/arm64) change where and what.
set -euo pipefail
PREFIX=${PREFIX:-ghcr.io/dougbotapp}
PLATFORMS=${PLATFORMS:-linux/amd64,linux/arm64}
BUILDER=${BUILDER:-dougbot-multiarch}
push=true
case "${1:-}" in
"") ;;
--dry-run) push=false ;;
*) echo "usage: deploy/publish-meeting-images.sh [--dry-run]" >&2 && exit 2 ;;
esac
cd "$(dirname "$0")/.."
commit=$(git rev-parse HEAD)
if ! docker buildx inspect "$BUILDER" >/dev/null 2>&1; then
  docker buildx create --name "$BUILDER" --driver docker-container >/dev/null
fi
output=(--output "type=image,push=$push")
for name in meeting-egress meeting-bot; do
  docker buildx build --builder "$BUILDER" --platform "$PLATFORMS" \
    --label "org.opencontainers.image.source=https://github.com/DougBotAPP/dougbot" \
    --label "org.opencontainers.image.revision=$commit" \
    -t "$PREFIX/$name:doug-$commit" -t "$PREFIX/$name:latest" \
    "${output[@]}" "deploy/$name"
  if $push; then echo "published $PREFIX/$name:doug-$commit and :latest"; else echo "built $PREFIX/$name (not pushed)"; fi
done
