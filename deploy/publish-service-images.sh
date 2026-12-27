#!/usr/bin/env bash
# Publishes the images of the compose file's other services, the ones built from this repository's deploy/ folders:
# backup and speech (the `backup` and `speech` profiles), the meeting bot's two (on in every install,
# docs/adr/doug-0126-meeting-bot.md) and the WhatsApp gateway (the `whatsapp` service, on in every install,
# docs/adr/doug-0001-whatsapp-numbers.md). Each goes to ghcr.io/dougbotapp/<name> for amd64 and arm64 at once, from
# the checkout this script is in, tagged doug-<commit> and latest. dougbot.app's update runs it beside
# deploy/publish-image.sh, so a self-hosted server that turns a profile on runs the same code dougbot.app runs, never
# an image of the project this one comes from (docs/adr/doug-0044-dougbot-official-repo.md, addendum 2026-12-07).
#   deploy/publish-service-images.sh [--dry-run] [name ...]
#     name       backup, speech, meeting-egress, meeting-bot or whatsapp; none means all five
#     --dry-run  builds every platform and pushes nothing
#
# Same builder and emulation as deploy/publish-image.sh (a docker-container buildx builder, qemu-user-static for the
# other platform). Nothing compiles under that emulation: Go's compiler stopped for good there. Docker
# must already be signed in to ghcr.io with a token that writes the packages.
#
# PREFIX (ghcr.io/dougbotapp) and PLATFORMS (linux/amd64,linux/arm64) change where and what. BUILD_LIMIT (25m) ends a
# build that takes longer, as one that failed: dougbot.app's next update waits for this script.
set -euo pipefail
PREFIX=${PREFIX:-ghcr.io/dougbotapp}
PLATFORMS=${PLATFORMS:-linux/amd64,linux/arm64}
BUILDER=${BUILDER:-dougbot-multiarch}
BUILD_LIMIT=${BUILD_LIMIT:-25m}
ALL=(backup speech meeting-egress meeting-bot whatsapp)
usage() { echo "usage: deploy/publish-service-images.sh [--dry-run] [backup|speech|meeting-egress|meeting-bot|whatsapp]..." >&2 && exit 2; }
push=true
names=()
for arg in "$@"; do
  case $arg in
  --dry-run) push=false ;;
  backup | speech | meeting-egress | meeting-bot | whatsapp) names+=("$arg") ;;
  *) usage ;;
  esac
done
[[ ${#names[@]} -gt 0 ]] || names=("${ALL[@]}")
cd "$(dirname "$0")/.."
commit=$(git rev-parse HEAD)
if ! docker buildx inspect "$BUILDER" >/dev/null 2>&1; then
  docker buildx create --name "$BUILDER" --driver docker-container >/dev/null
fi
pids=()
for name in "${names[@]}"; do
  # Independent service builds run in parallel; one that fails doesn't keep the others from going out.
  (
    timeout -k 30s "$BUILD_LIMIT" docker buildx build --builder "$BUILDER" --platform "$PLATFORMS" \
      --label "org.opencontainers.image.source=https://github.com/DougBotAPP/dougbot" \
      --label "org.opencontainers.image.revision=$commit" \
      -t "$PREFIX/$name:doug-$commit" -t "$PREFIX/$name:latest" \
      --output "type=image,push=$push" "deploy/$name"
  ) &
  pids+=("$!")
done
failed=()
for i in "${!names[@]}"; do
  name=${names[$i]}
  if wait "${pids[$i]}"; then
    if $push; then echo "published $PREFIX/$name:doug-$commit and :latest"; else echo "built $PREFIX/$name (not pushed)"; fi
  else
    failed+=("$name")
  fi
done
if [[ ${#failed[@]} -gt 0 ]]; then
  echo "not published: ${failed[*]}" >&2
  exit 1
fi
