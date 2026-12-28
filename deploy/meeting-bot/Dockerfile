FROM oven/bun:1-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    xvfb \
    xdotool \
    pulseaudio \
    pulseaudio-utils \
    ffmpeg \
    ca-certificates \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

ENV CHROME_BIN=/usr/bin/chromium
ENV MEETING_LOGO_Y4M=/app/assets/dougbot-notes-logo.y4m

WORKDIR /app
# Copy avatar generator and static logo before runtime .ts files so code edits keep the generated camera layer cached.
COPY avatar.ts ./
COPY assets ./assets

# Pre-generate static 1 FPS virtual camera frame with the official DougBot logo
RUN mkdir -p /app/assets && bun -e 'import { ensureDougBotLogoY4m, ensureSilentWav } from "./avatar.ts"; ensureSilentWav("/app/assets/silence.wav"); const p = await ensureDougBotLogoY4m("/app/assets/dougbot-notes-logo.y4m"); if (!p) process.exit(1);'

COPY . .

# The bot's own Google sign-in, when it has one: a volume here keeps it (account.ts, sign-in.ts).
RUN mkdir -p /account && chown bun:bun /account && chmod 700 /account

# The container's root is read-only: what Chromium, PulseAudio and fontconfig keep under a home goes to the tmpfs.
ENV HOME=/tmp

USER bun
EXPOSE 8092
CMD ["bun", "server.ts"]
