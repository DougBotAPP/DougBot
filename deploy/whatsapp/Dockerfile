# syntax=docker/dockerfile:1
# The `whatsapp` service of docker-compose.yml: Evolution Go (Apache-2.0), the gateway that keeps each number's
# WhatsApp Web session (docs/adr/doug-0001-whatsapp-numbers.md). Built from the fork the app's adapter was written
# against, at a fixed commit, with whatsmeow (MPL-2.0, go.mau.fi/whatsmeow) taken from its own repository at a fixed
# release instead of the fork's copy of May 2026, which never acknowledged the <status> stanzas WhatsApp sends since:
# a number stayed connected and stopped receiving, or got its messages late, and the connection dropped every half
# hour or so (addendum 2026-12-07 of doug-0001). whatsmeow-api.patch follows that release's newer blocklist and
# status-message calls, as Evolution Go 0.7.3 did. A newer whatsmeow is a new WHATSMEOW_VERSION. voice-waveform.patch
# gives a voice message its bars, measured from the recording as WhatsApp's own apps do: the fork sent none with an
# uploaded file and a fixed fake with a link, so a voice note arrived without its waveform (addendum 2026-12-09).
# quoted-message.patch makes a reply say who wrote the message it answers and carry it: the fork sent both empty, so in
# a group every phone showed the reply as quoting its own person (addendum 2026-12-21).
# The compiler runs on this machine's own platform and builds for the other one (xx: the target's C libraries, with
# clang): under emulation it stopped for good on arm64, most times (doug-0044, addendum 2026-12-19).
FROM --platform=$BUILDPLATFORM tonistiigi/xx:1.9.0@sha256:c64defb9ed5a91eacb37f96ccc3d4cd72521c4bd18d5442905b95e2226b0e707 AS xx

FROM --platform=$BUILDPLATFORM golang:1.26.10-alpine AS build
COPY --from=xx / /
ARG EVOLUTION_GO_REPO=https://github.com/fmedeiros95/evolution-go
ARG EVOLUTION_GO_COMMIT=a226eac7d9b5e38cffbb9069e5ccdcbaad7ffb05
ARG WHATSMEOW_VERSION=v0.0.0-20261202155347-f9f3b1a41006
RUN apk add --no-cache git clang lld
WORKDIR /build
RUN git init -q . && git remote add origin "$EVOLUTION_GO_REPO" \
  && git fetch -q --depth 1 origin "$EVOLUTION_GO_COMMIT" && git checkout -q FETCH_HEAD
# The fork's go.mod points whatsmeow at its submodule; the module's own release replaces it, checked against
# sum.golang.org like every other module. Download modules before applying local patches so patch edits hit cache.
RUN --mount=type=cache,target=/go/pkg/mod \
  go mod edit -dropreplace go.mau.fi/whatsmeow -droprequire go.mau.fi/whatsmeow \
  && go get "go.mau.fi/whatsmeow@$WHATSMEOW_VERSION" && go mod download
COPY whatsmeow-api.patch voice-waveform.patch quoted-message.patch /tmp/
RUN --mount=type=cache,target=/go/pkg/mod \
  git apply /tmp/whatsmeow-api.patch /tmp/voice-waveform.patch /tmp/quoted-message.patch \
  && go mod tidy
ARG TARGETPLATFORM
RUN xx-apk add --no-cache gcc musl-dev libjpeg-turbo-dev libwebp-dev
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
  CGO_ENABLED=1 xx-go build -buildvcs=false -ldflags "-s -w -X main.version=$(cat VERSION)-dougbot" -o server ./cmd/evolution-go \
  && xx-verify server

FROM alpine:3.19
RUN apk add --no-cache tzdata ffmpeg libjpeg-turbo libwebp
WORKDIR /app
COPY --from=build /build/server .
COPY --from=build /build/manager/dist ./manager/dist
COPY --from=build /build/VERSION ./VERSION
COPY --from=build /build/LICENSE /build/NOTICE ./
ENV TZ=America/Sao_Paulo
ENTRYPOINT ["/app/server"]
