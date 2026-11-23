# DougBot image: API, WebSocket, workers and the web app in one Bun process.
# Self-hosting runs it with docker-compose.yml; agentes.chat Cloud runs the same image.
FROM oven/bun:1.4.4
# DougBot: the published image belongs to the official repository, so whoever can read the repository can pull it
# (docs/adr/doug-0044-dougbot-official-repo.md).
LABEL org.opencontainers.image.source="https://github.com/DougBotAPP/dougbot"
WORKDIR /app
# ffmpeg makes the light copy of a video in review for phones (docs/adr/doug-0007-video-review.md); without it the
# apps play the original.
RUN apt-get update  && apt-get install -y --no-install-recommends ffmpeg  && rm -rf /var/lib/apt/lists/*
# The Doug's browser on the server (docs/adr/doug-0062-doug-server-browser.md): Debian's Chromium and the pinned
# agent-browser release, checked against its SHA-256 (AGENT_BROWSER_VERSION and AGENT_BROWSER_SHA256 in
# packages/adapters/src/machine-protocol.ts; a test holds them equal). SERVER_BROWSER=off leaves them unused.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && case "$(dpkg --print-architecture)" in \
      amd64) target=linux-x64; sha=b69e0f5ea76dcb51f8f75da6bcb87c7f4d81f79b5738f1f08bd121b51cb3dc57 ;; \
      arm64) target=linux-arm64; sha=a219b10251ecd85e5787d1126dc969d926ac8d2dea325f9d94413907a8856f40 ;; \
      *) echo "no agent-browser for this architecture" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/agent-browser \
      "https://github.com/vercel-labs/agent-browser/releases/download/v0.42.0/agent-browser-${target}" \
 && echo "${sha}  /usr/local/bin/agent-browser" | sha256sum -c - \
 && chmod 755 /usr/local/bin/agent-browser
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium
# A named volume mounted on an empty image directory takes its owner: FILES_DIR in docker-compose.yml.
RUN install -d -o bun -g bun /data/files
COPY . .
RUN bun install --frozen-lockfile \
 && bun run --filter '@dougbot/web' build \
 && bun build apps/server/runner/main.ts --target=node --banner '#!/usr/bin/env node' --outfile apps/web/dist/runner/agentes-runner.mjs
# DougBot: the setup the installer runs, served at /install/setup.js so it matches this image
# (docs/adr/doug-0044-dougbot-official-repo.md).
RUN bun build packages/setup/src/index.ts --target=node --banner '#!/usr/bin/env node' --outfile apps/web/dist/install/setup.js
# The root filesystem can be read-only: the server writes only to /tmp and FILES_DIR, and the
# base image already turns off Bun's transpiler cache (BUN_RUNTIME_TRANSPILER_CACHE_PATH=0).
# The commit this image was built from (`--build-arg DOUG_COMMIT=$(git rev-parse HEAD)`): the owner's update button
# compares it with the newest published image (docs/adr/doug-0063-update-from-the-app.md). Last, so it never costs the
# layers above their cache.
ARG DOUG_COMMIT=""
ENV NODE_ENV=production \
    WEB_DIR=/app/apps/web/dist \
    PORT=3000 \
    DOUG_COMMIT=$DOUG_COMMIT
USER bun
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=120s \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# ENTRYPOINT, not CMD, so `docker compose run --rm agentes migrate` reaches main.ts as argv. An
# absolute path: `docker run -w /work … setup` runs it from the directory being set up.
ENTRYPOINT ["bun", "/app/apps/server/src/main.ts"]
