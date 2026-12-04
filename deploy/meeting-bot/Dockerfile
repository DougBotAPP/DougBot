FROM oven/bun:1-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    xvfb \
    pulseaudio \
    pulseaudio-utils \
    ffmpeg \
    ca-certificates \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

ENV CHROME_BIN=/usr/bin/chromium
ENV MEETING_LOGO_Y4M=/app/assets/dougbot-notes-logo.y4m

WORKDIR /app
COPY . .

# Pre-generate static 1 FPS virtual camera frame with the official DougBot logo
RUN mkdir -p /app/assets && bun -e 'import { ensureDougBotLogoY4m } from "./avatar.ts"; const p = await ensureDougBotLogoY4m("/app/assets/dougbot-notes-logo.y4m"); if (!p) process.exit(1);'

USER bun
EXPOSE 8092
CMD ["bun", "server.ts"]
