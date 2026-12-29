# DougBot image: API, WebSocket, workers and the web app in one Bun process.
# Self-hosting runs it with docker-compose.yml; agentes.chat Cloud runs the same image.
#
# One Dockerfile for amd64 and arm64 (docs/adr/doug-0044-dougbot-official-repo.md, addendum 2026-11-23). Bun runs only
# on the machine that builds: the build stage compiles there, then installs the packages for the image's platform
# (`--cpu`), whose native parts are prebuilt per platform. The image's own stage runs no Bun at build time, so an
# amd64 server builds the arm64 image without Bun under QEMU, which crashes (only apt runs emulated).
FROM --platform=$BUILDPLATFORM oven/bun:1.4.4 AS build
WORKDIR /app
COPY . .
# The commit's export for the source offer is read by its own stage below and never ships as it is.
RUN rm -rf .source-offer \
 && bun install --frozen-lockfile \
 && bun -e 'import { probeSecondBrain } from "./packages/engine/src/context/second-brain"; if (probeSecondBrain() !== "qmd") throw Error("QMD probe failed")' \
 && bun run --filter '@dougbot/web' build \
 && bun build apps/server/runner/main.ts --target=node --minify --banner '#!/usr/bin/env node' --outfile apps/web/dist/runner/agentes-runner.mjs \
 && cp apps/web/dist/runner/agentes-runner.mjs apps/web/dist/runner/dougbot-runner.mjs
# The runner under both its names (apps/server/runner/names.ts): a computer's update fetches the one it runs as.
# DougBot: the setup the installer runs, served at /install/setup.js so it matches this image
# (docs/adr/doug-0044-dougbot-official-repo.md), and the `doug` command, at /install/doug.js
# (docs/adr/doug-0220-local-folder-and-cli.md).
RUN bun build packages/setup/src/index.ts --target=node --minify --banner '#!/usr/bin/env node' --outfile apps/web/dist/install/setup.js \
 && bun build packages/cli/src/index.ts --target=node --minify --banner '#!/usr/bin/env node' --outfile apps/web/dist/install/doug.js
# The Doug team's texts, when the build context has them (`.doug-texts/texts.json`, never in git:
# docs/adr/doug-0063-protected-house-material.md, addendum 2026-12-03): taken out of the code tree into /doug-texts.
# Only the bundle the cleaning made goes in. Without a file, or with a broken, incomplete or original one, the image
# carries none and the build goes on, saying why (also in doug-team-texts.status).
RUN bun packages/engine/scripts/doug-team-image.ts .doug-texts /doug-texts
# The packages again, for the platform the image runs on (amd64 → x64, arm64 → arm64), scoped to the server and
# client workspaces without optional peer contagion (`--omit=peer` keeps mobile/RN/Expo/TS/esbuild peers out).
# No install scripts: they would run this machine's binaries against the other platform's, and nothing the server
# runs needs one. Bundle the server entrypoint, freeze-watch worker and upgrade check into a clean /runtime tree
# holding only runtime assets (bundled JS, external WASM/native packages, SQL migrations, brand fonts, web dist
# and client configs) and swap it into /app so dev node_modules, mobile/desktop sources and tests never ship.
ARG TARGETARCH
RUN find . -name node_modules -type d -prune -exec rm -rf {} + \
 && bun install --frozen-lockfile --ignore-scripts --os=linux --cpu="$([ "$TARGETARCH" = amd64 ] && echo x64 || echo "${TARGETARCH:-x64}")" --production --filter '@dougbot/server' --filter '@dougbot/clients' --omit=peer \
 && mkdir -p /runtime/apps/server/dist /runtime/apps/server/test /runtime/apps/web /runtime/packages/db/migrations/meta /runtime/packages/engine /runtime/clients \
 && bun build apps/server/src/main.ts apps/server/src/freeze-watch-worker.ts apps/server/test/memory-upgrade.ts \
      --target=bun --minify --splitting --entry-naming='[name].[ext]' --outdir /runtime/apps/server/dist \
      --external @electric-sql/pglite --external @electric-sql/pglite-pgvector --external @electric-sql/pglite-tools \
      --external libpg-query --external @resvg/resvg-wasm --external @1password/sdk \
 && bun -e 'import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs"; import { dirname, join } from "node:path"; const seen = new Set<string>(); const skip = (p: string) => /\.(?:map|d\.[cm]?ts)$/.test(p); const findPkg = (name: string, from: string): string => { for (let d = from; ; d = dirname(d)) { const c = join(d, "node_modules", name); if (existsSync(join(c, "package.json"))) return realpathSync(c); if (dirname(d) === d) throw new Error(`missing ${name} from ${from}`); } }; const copyPkg = (name: string, from: string) => { if (seen.has(name)) return; seen.add(name); const src = findPkg(name, from); const dest = join("/runtime/node_modules", name); mkdirSync(dirname(dest), { recursive: true }); cpSync(src, dest, { recursive: true, dereference: true, filter: (p) => !skip(p) }); const pkg = JSON.parse(readFileSync(join(src, "package.json"), "utf8")); for (const dep of Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) })) { try { copyPkg(dep, src); } catch (err) { if (pkg.dependencies?.[dep]) throw err; } } }; for (const [name, from] of [["@electric-sql/pglite", "packages/db"], ["@electric-sql/pglite-pgvector", "packages/db"], ["@electric-sql/pglite-tools", "packages/db"], ["libpg-query", "packages/engine"], ["@resvg/resvg-wasm", "packages/engine"], ["@1password/sdk", "packages/adapters"]] as const) copyPkg(name, join(process.cwd(), from));' \
 && cp packages/db/migrations/*.sql /runtime/packages/db/migrations/ \
 && cp packages/db/migrations/meta/_journal.json /runtime/packages/db/migrations/meta/ \
 && cp -a packages/engine/assets /runtime/packages/engine/assets \
 && cp -a apps/web/dist /runtime/apps/web/dist \
 && for dir in clients/*/; do \
      [ -d "$dir" ] || continue; \
      mkdir -p "/runtime/$dir"; \
      [ -f "${dir}config.json" ] && cp "${dir}config.json" "/runtime/${dir}config.json"; \
      if [ -f "${dir}client.ts" ]; then \
        bun build "${dir}client.ts" --target=bun --minify --outfile "/runtime/${dir}client.ts" \
          --external @electric-sql/pglite --external @electric-sql/pglite-pgvector --external @electric-sql/pglite-tools \
          --external libpg-query --external @resvg/resvg-wasm --external @1password/sdk; \
      fi; \
    done \
 && cp package.json LICENSE NOTICE /runtime/ \
 && ln -sfn ../../packages/db/migrations /runtime/apps/server/migrations \
 && ln -sfn ../../packages/engine/assets /runtime/apps/server/assets \
 && ln -sfn ../dist/memory-upgrade.js /runtime/apps/server/test/memory-upgrade.ts \
 && rm -rf /app \
 && mv /runtime /app

# Firecrawl Local (docs/adr/doug-0113-firecrawl-local.md): the pinned release, compiled from its source. Like Bun above,
# the compiler runs on the machine that builds: for the other platform it cross-compiles, so an amd64 server doesn't
# spend an hour on it under QEMU. cmake is for aws-lc-sys, its TLS. Strip symbols from the release binary.
FROM --platform=$BUILDPLATFORM rust:1-slim-bookworm AS firecrawl-local
ARG BUILDARCH
ARG TARGETARCH
ENV CARGO_PROFILE_RELEASE_STRIP=true
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake pkg-config \
 && case "${TARGETARCH:-$BUILDARCH}" in \
      "$BUILDARCH") triple="$(rustc -vV | sed -n 's/^host: //p')" ;; \
      amd64) triple=x86_64-unknown-linux-gnu; gnu=x86-64-linux-gnu; cc=x86_64-linux-gnu ;; \
      arm64) triple=aarch64-unknown-linux-gnu; gnu=aarch64-linux-gnu; cc=aarch64-linux-gnu ;; \
      *) echo "no firecrawl-local for this architecture" >&2; exit 1 ;; \
    esac \
 && if [ -n "${cc:-}" ]; then \
      apt-get install -y --no-install-recommends "g++-${gnu}" \
      && rustup target add "$triple" \
      && under="$(echo "$triple" | tr - _)" \
      && export "CC_${under}=${cc}-gcc" "CXX_${under}=${cc}-g++" "AR_${under}=${cc}-ar" \
           "CARGO_TARGET_$(echo "$under" | tr '[:lower:]' '[:upper:]')_LINKER=${cc}-gcc"; \
    fi \
 && cargo install firecrawl-local --version 0.1.1 --locked --target "$triple" \
 && rm -rf /var/lib/apt/lists/*

# The source this image was built from, for the server to offer its users (AGPL-3.0 section 13,
# docs/adr/doug-0125-source-offer.md). The context has no .git, so the commit's files come from git before the build,
# as `.source-offer/commit.tar` (`git archive --format=tar HEAD`, as deploy/publish-image.sh does); without it, or
# without DOUG_COMMIT, the image carries no archive. Nothing serves it unless SOURCE_ARCHIVE=on.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.4 AS source-offer
WORKDIR /offer
COPY scripts/source-offer.ts scripts/leak-names.ts tool/
COPY .source-offer/ in/
ARG DOUG_COMMIT=""
RUN bun tool/source-offer.ts --in in --out out --commit "$DOUG_COMMIT"

# Curated OFL typography pack for SONY video production: built on the builder's platform so the final image runs no
# Bun under QEMU and never falls back to generic system fonts.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.4 AS sony-fonts
WORKDIR /fonts-build
COPY packages/engine/src/sony-fonts.ts packages/engine/src/sony-fonts.ts
COPY scripts/sony-fonts-install.ts scripts/sony-fonts-install.ts
RUN bun scripts/sony-fonts-install.ts --dir /sony-fonts --no-fc-cache

FROM oven/bun:1.4.4
# DougBot: the published image belongs to the official repository, so whoever can read the repository can pull it
# (docs/adr/doug-0044-dougbot-official-repo.md).
LABEL org.opencontainers.image.source="https://github.com/DougBotAPP/dougbot"
WORKDIR /app
# ffmpeg makes the light copy of a video in review for phones (docs/adr/doug-0007-video-review.md); without it the
# apps play the original. The Doug's browser on the server (docs/adr/doug-0062-doug-server-browser.md): Debian's
# Chromium and the pinned agent-browser release, checked against its SHA-256 (AGENT_BROWSER_VERSION and
# AGENT_BROWSER_SHA256 in packages/adapters/src/machine-protocol.ts; a test holds them equal). SERVER_BROWSER=off
# leaves them unused. One apt layer avoids duplicating dpkg metadata and drops man/info/apt caches.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg chromium fontconfig fonts-liberation fonts-noto-color-emoji ca-certificates curl \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /usr/share/man/* /usr/share/info/* \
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
RUN case "$(dpkg --print-architecture)" in \
      amd64) target=linux-amd64; sha=55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef ;; \
      arm64) target=linux-arm64; sha=113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373 ;; \
      *) echo "no cloudflared for this architecture" >&2; exit 1 ;; \
    esac \
 && curl -fsSL --proto '=https' --retry 3 -o /usr/local/bin/cloudflared \
      "https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/cloudflared-${target}" \
 && echo "${sha}  /usr/local/bin/cloudflared" | sha256sum -c - \
 && chmod 755 /usr/local/bin/cloudflared
# Firecrawl Local and the Chromium it renders JavaScript pages with: no sandbox of Chrome's own, which needs the
# capabilities the container drops. FIRECRAWL_LOCAL=off leaves it unused.
COPY --from=firecrawl-local /usr/local/cargo/bin/firecrawl-local /usr/local/bin/firecrawl-local
RUN printf '#!/bin/sh\nexec /usr/bin/chromium --no-sandbox "$@"\n' > /usr/local/bin/firecrawl-chromium \
 && chmod 755 /usr/local/bin/firecrawl-chromium
ENV FIRECRAWL_CHROME_PATH=/usr/local/bin/firecrawl-chromium
# Pre-installed curated OFL font pack for SONY video production and Fontconfig discovery.
COPY --from=sony-fonts /sony-fonts /usr/local/share/fonts/sony
RUN fc-cache -f /usr/local/share/fonts/sony
ENV SONY_FONT_DIRS=/usr/local/share/fonts/sony
# The Doug team's texts, outside /app and the web app: the server reads them at boot, no route serves them.
COPY --from=build /doug-texts/ /usr/local/share/dougbot/
# A named volume mounted on an empty image directory takes its owner: FILES_DIR in docker-compose.yml.
RUN install -d -o bun -g bun /data/files
COPY --from=build /app /app
COPY --from=source-offer /offer/out /app/source-offer
# The root filesystem can be read-only: the server writes only to /tmp and FILES_DIR, and the
# base image already turns off Bun's transpiler cache (BUN_RUNTIME_TRANSPILER_CACHE_PATH=0).
# The commit this image was built from (`--build-arg DOUG_COMMIT=$(git rev-parse HEAD)`): the owner's update button
# compares it with the newest published image (docs/adr/doug-0063-update-from-the-app.md). Last, so it never costs the
# layers above their cache. DOUG_BUILT_AT (`$(git log -1 --format=%cI)`) is that commit's date: DougBot's own site names it
# as the newest server's (docs/adr/doug-0071-outdated-server-notice.md).
ARG DOUG_COMMIT=""
ARG DOUG_BUILT_AT=""
ENV NODE_ENV=production \
    WEB_DIR=/app/apps/web/dist \
    SOURCE_ARCHIVE_DIR=/app/source-offer \
    PORT=3000 \
    DOUG_COMMIT=$DOUG_COMMIT \
    DOUG_BUILT_AT=$DOUG_BUILT_AT
USER bun
EXPOSE 3000
# Often while it starts, so a deploy knows within seconds (--start-interval, which takes Docker 25 to build; an older one runs the image without it); once a
# minute after that, since each check starts a Bun of its own, a cost a small server feels.
HEALTHCHECK --interval=60s --timeout=5s --start-period=120s --start-interval=5s \
  CMD ["bun", "--smol", "-e", "const b='http://127.0.0.1:'+(process.env.PORT||3000);Promise.all([fetch(b+'/api/health'),fetch(b+'/'),fetch(b+'/index.html')]).then(async([h,root,p])=>{if(!h.ok||!root.ok||!p.ok)process.exit(1);const t=(await p.text()).replace(/<noscript\\b[^>]*>[\\s\\S]*?<\\/noscript>/gi,'');const sm=/<script\\b(?=[^>]*\\btype=[\"']?module[\"']?)[^>]*\\bsrc=[\"'](\\/assets\\/[^\"']+)[\"']/i.exec(t);const cm=/<link\\b(?=[^>]*\\brel=[\"']?stylesheet[\"']?)[^>]*\\bhref=[\"'](\\/assets\\/[^\"']+)[\"']/i.exec(t);if(!sm||!cm)process.exit(1);const [s,c]=await Promise.all([fetch(b+sm[1]),fetch(b+cm[1])]);process.exit(s.ok&&c.ok?0:1)},()=>process.exit(1))"]
# ENTRYPOINT, not CMD, so `docker compose run --rm agentes migrate` reaches main.js as argv. An
# absolute path: `docker run -w /work … setup` runs it from the directory being set up.
ENTRYPOINT ["bun", "/app/apps/server/dist/main.js"]
