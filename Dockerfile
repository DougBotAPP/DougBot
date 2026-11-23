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
# A named volume mounted on an empty image directory takes its owner: FILES_DIR in docker-compose.yml.
RUN install -d -o bun -g bun /data/files
COPY . .
RUN bun install --frozen-lockfile \
 && bun run --filter '@dougbot/web' build \
 && bun build apps/server/runner/main.ts --target=node --banner '#!/usr/bin/env node' --outfile apps/web/dist/runner/agentes-runner.mjs \
 && cp apps/web/dist/runner/agentes-runner.mjs apps/web/dist/runner/dougbot-runner.mjs
# The runner under both its names (apps/server/runner/names.ts): a computer's update fetches the one it runs as.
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
