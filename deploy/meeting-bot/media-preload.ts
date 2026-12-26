/** Serialized into the main world before the platform acquires its devices. Keep this function self-contained. */
function installMedia() {
  const local = ["127.0.0.1", "localhost"].includes(location.hostname);
  if (
    !local &&
    (location.protocol !== "https:" ||
      !["meet.google.com", "teams.live.com", "teams.microsoft.com"].includes(location.hostname))
  )
    return;
  if (!navigator.mediaDevices || "__dougMedia" in window) return;

  const documentId = crypto.randomUUID();
  const ctx = new AudioContext({ sampleRate: 48000 });
  const ensureRunning = async () => {
    if (ctx.state !== "running")
      await Promise.race([ctx.resume(), new Promise((resolve) => setTimeout(resolve, 1200))]);
    return ctx.state === "running";
  };
  // Only stream destinations. Routing either bus to the speakers would transcribe our own output.
  function bus() {
    const output = new MediaStreamAudioDestinationNode(ctx, { channelCount: 1, channelCountMode: "explicit" });
    const zero = new ConstantSourceNode(ctx, { offset: 0 });
    zero.connect(output);
    zero.start();
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, ctx.currentTime);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    const wave = new Uint8Array(analyser.fftSize);
    gain.connect(analyser);
    analyser.connect(output);
    const nodes = new Set<AudioBufferSourceNode>();
    let until = 0;
    let fadeTimer: number | null = null;
    const queuedMs = () => Math.ceil(Math.max(0, until - ctx.currentTime) * 1000);
    const clearNodes = () => {
      for (const node of nodes) {
        try {
          node.stop();
          node.disconnect();
        } catch {}
      }
      nodes.clear();
      until = 0;
    };
    function stop() {
      if (fadeTimer !== null) {
        clearTimeout(fadeTimer);
        fadeTimer = null;
      }
      gain.gain.cancelScheduledValues(ctx.currentTime);
      gain.gain.setValueAtTime(0, ctx.currentTime);
      clearNodes();
    }
    /** Smooth linear ramp-down (default 120 ms) so barge-in yields naturally without a harsh digital click. */
    function fadeStop(ms = 120) {
      if (fadeTimer !== null) {
        clearTimeout(fadeTimer);
        fadeTimer = null;
      }
      const now = ctx.currentTime;
      const cur = Math.max(0.0001, gain.gain.value);
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(cur, now);
      gain.gain.linearRampToValueAtTime(0, now + Math.max(0.02, ms / 1000));
      until = 0;
      fadeTimer = window.setTimeout(
        () => {
          fadeTimer = null;
          clearNodes();
        },
        Math.max(20, ms + 15),
      );
    }
    function level() {
      analyser.getByteTimeDomainData(wave);
      let sum = 0;
      for (let i = 0; i < wave.length; i++) {
        const v = (wave[i]! - 128) / 128;
        sum += v * v;
      }
      return Math.min(1, Math.sqrt(sum / wave.length) * 3.8);
    }
    function push(encoded: string) {
      const raw = atob(encoded);
      const n = raw.length / 2;
      if (!Number.isInteger(n) || n > 8192) throw new RangeError("PCM16LE");
      const start = Math.max(ctx.currentTime, until);
      if (start + n / 24000 - ctx.currentTime > 2.000001) return -1;
      if (!n) return queuedMs();
      const buffer = ctx.createBuffer(1, n, 24000);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < n; i++) {
        const sample = raw.charCodeAt(2 * i) | (raw.charCodeAt(2 * i + 1) << 8);
        data[i] = ((sample << 16) >> 16) / 32768;
      }
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      nodes.add(node);
      node.onended = () => {
        nodes.delete(node);
        node.disconnect();
      };
      node.connect(gain);
      node.start(start);
      until = start + buffer.duration;
      return queuedMs();
    }
    return {
      track: output.stream.getAudioTracks()[0]!,
      push,
      stop,
      fadeStop,
      level,
      queuedMs,
      open() {
        if (fadeTimer !== null) {
          clearTimeout(fadeTimer);
          fadeTimer = null;
        }
        const now = ctx.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(1, now + 0.02);
      },
      dispose() {
        stop();
        zero.stop();
        zero.disconnect();
        gain.disconnect();
        analyser.disconnect();
        for (const track of output.stream.getTracks()) track.stop();
      },
    };
  }
  const mic = bus();
  // Live animated presence camera (640x360 @ 15 FPS): blinking eyes, attentive listening halo,
  // thinking orbital arc, presenting badge, and real-time voice-reactive ring driven by Doug's mic bus.
  const presence = {
    mode: "listening" as "listening" | "thinking" | "speaking" | "presenting",
    participantSpeaking: false,
    smoothLevel: 0,
    phase: 0,
    nextBlinkAt: performance.now() + 3400,
    blinkUntil: 0,
  };
  let presenceCam: { track: MediaStreamTrack; timer: number; wake: () => void } | null = null;
  const wakePresence = () => presenceCam?.wake();
  function ensurePresenceCamera(): MediaStreamTrack {
    if (presenceCam && presenceCam.track.readyState !== "ended") return presenceCam.track;
    const w = 640;
    const h = 360;
    const cx = w / 2;
    const cy = h / 2 - 14;
    const pillY = cy + 108;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext("2d", { alpha: false })!;
    const drawRoundRect = (ctx: CanvasRenderingContext2D, x: number, y: number, rw: number, rh: number, r: number) => {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + rw, y, x + rw, y + rh, r);
      ctx.arcTo(x + rw, y + rh, x, y + rh, r);
      ctx.arcTo(x, y + rh, x, y, r);
      ctx.arcTo(x, y, x + rw, y, r);
      ctx.closePath();
    };
    const roundRect = (x: number, y: number, rw: number, rh: number, r: number) => drawRoundRect(g, x, y, rw, rh, r);

    // Pre-render the static DougBot lime squircle badge + inner dark head silhouette once onto an offscreen canvas.
    const badgeDim = 160;
    const badgeHalf = badgeDim / 2;
    const badgeCanvas = document.createElement("canvas");
    badgeCanvas.width = badgeDim;
    badgeCanvas.height = badgeDim;
    const bg = badgeCanvas.getContext("2d")!;
    drawRoundRect(bg, badgeHalf - 74, badgeHalf - 74, 148, 148, 36);
    bg.fillStyle = "#9cfa05";
    bg.fill();
    drawRoundRect(bg, badgeHalf - 48, badgeHalf - 38, 96, 88, 24);
    bg.fillStyle = "#0a0a0a";
    bg.fill();
    drawRoundRect(bg, badgeHalf - 12, badgeHalf - 46, 48, 32, 10);
    bg.fillStyle = "#0a0a0a";
    bg.fill();

    // Offscreen status pill cache: only re-rendered when label text or accent color changes.
    const pillCanvas = document.createElement("canvas");
    pillCanvas.width = 400;
    pillCanvas.height = 36;
    const pg = pillCanvas.getContext("2d")!;
    let cachedPillKey = "";
    const ensurePill = (labelText: string, accent: string) => {
      const key = `${labelText}|${accent}`;
      if (key === cachedPillKey) return;
      cachedPillKey = key;
      pg.clearRect(0, 0, pillCanvas.width, pillCanvas.height);
      pg.font = "600 15px -apple-system, BlinkMacSystemFont, sans-serif";
      const tw = pg.measureText(labelText).width;
      const pw = tw + 38;
      const pcx = pillCanvas.width / 2;
      const pcy = pillCanvas.height / 2;
      drawRoundRect(pg, pcx - pw / 2, pcy - 15, pw, 30, 15);
      pg.fillStyle = "rgba(255, 255, 255, 0.08)";
      pg.fill();
      pg.beginPath();
      pg.arc(pcx - pw / 2 + 16, pcy, 4.5, 0, Math.PI * 2);
      pg.fillStyle = `rgb(${accent})`;
      pg.fill();
      pg.fillStyle = "#e6edf3";
      pg.textAlign = "left";
      pg.textBaseline = "middle";
      pg.fillText(labelText, pcx - pw / 2 + 27, pcy + 0.5);
    };

    const drawEyes = (scale: number, lookX: number, blinking: boolean) => {
      const eyeH = blinking ? 3 : 30 * scale;
      const eyeY = cy + 12 * scale - eyeH / 2;
      g.fillStyle = "#ffffff";
      roundRect(cx - 26 * scale + lookX, eyeY, 16 * scale, eyeH, Math.min(7, eyeH / 2));
      g.fill();
      roundRect(cx + 10 * scale + lookX, eyeY, 16 * scale, eyeH, Math.min(7, eyeH / 2));
      g.fill();
    };

    let lastDrawAt = performance.now();
    let lastIdleStateKey = "";
    let lastIdleBlinking = false;
    let timer = 0;

    const schedule = (delayMs: number) => {
      if (timer) clearTimeout(timer);
      timer = window.setTimeout(tick, delayMs);
      if (presenceCam) presenceCam.timer = timer;
    };

    const draw = () => {
      const now = performance.now();
      const dt = Math.min(500, Math.max(16, now - lastDrawAt));
      lastDrawAt = now;
      presence.phase += (dt / 67) * 0.09;
      const speakingNow = Boolean(speech && mic.queuedMs() > 0);
      const rawLvl = speakingNow ? Math.max(0.18, mic.level()) : 0;
      presence.smoothLevel = speakingNow ? presence.smoothLevel * 0.65 + rawLvl * 0.35 : presence.smoothLevel * 0.65;
      if (!speakingNow && presence.smoothLevel < 0.005) presence.smoothLevel = 0;
      if (now >= presence.nextBlinkAt) {
        presence.blinkUntil = now + 150;
        presence.nextBlinkAt = now + 3200 + Math.random() * 2800;
      }
      const blinking = now < presence.blinkUntil;
      const mode = speakingNow ? "speaking" : share?.stream ? "presenting" : presence.mode;
      const accent =
        mode === "speaking"
          ? "156, 250, 5"
          : mode === "thinking"
            ? "250, 204, 21"
            : mode === "presenting"
              ? "56, 189, 248"
              : presence.participantSpeaking
                ? "74, 222, 128"
                : "156, 250, 5";
      const labelText =
        mode === "thinking"
          ? "Consultando dados..."
          : mode === "presenting"
            ? "Apresentando tela"
            : presence.participantSpeaking
              ? "Ouvindo você..."
              : "Doug · Ouvindo";

      const isAnimated =
        mode === "speaking" || mode === "thinking" || presence.participantSpeaking || presence.smoothLevel > 0;

      if (!isAnimated) {
        const stateKey = `${mode}|${accent}|${labelText}`;
        if (stateKey !== lastIdleStateKey) {
          // Render static idle backdrop, radial glow, pre-rendered badge, eyes, and pre-rendered pill once per state change.
          g.fillStyle = "#0a0c10";
          g.fillRect(0, 0, w, h);
          const grad = g.createRadialGradient(cx, cy, 30, cx, cy, 159);
          grad.addColorStop(0, `rgba(${accent}, 0.125)`);
          grad.addColorStop(1, "rgba(10, 12, 16, 0)");
          g.fillStyle = grad;
          g.fillRect(0, 0, w, h);
          g.drawImage(badgeCanvas, cx - badgeHalf, cy - badgeHalf);
          drawEyes(1, 0, blinking);
          ensurePill(labelText, accent);
          g.drawImage(pillCanvas, cx - pillCanvas.width / 2, pillY - pillCanvas.height / 2);
          lastIdleStateKey = stateKey;
          lastIdleBlinking = blinking;
        } else if (blinking !== lastIdleBlinking) {
          // Only repaint the tiny eye region inside the dark head silhouette when blinking toggles.
          g.fillStyle = "#0a0a0a";
          g.fillRect(cx - 32, cy - 8, 64, 40);
          drawEyes(1, 0, blinking);
          lastIdleBlinking = blinking;
        }
        return { isAnimated: false, blinking, now };
      }

      lastIdleStateKey = "";
      // Dark stage background
      g.fillStyle = "#0a0c10";
      g.fillRect(0, 0, w, h);

      const breathe = Math.sin(presence.phase * 0.45) * 0.5 + 0.5;
      const glowRadius = 150 + breathe * 18 + presence.smoothLevel * 72;
      const glowAlpha =
        mode === "speaking"
          ? 0.22 + presence.smoothLevel * 0.25
          : presence.participantSpeaking
            ? 0.18 + breathe * 0.08
            : 0.1 + breathe * 0.05;
      const grad = g.createRadialGradient(cx, cy, 30, cx, cy, glowRadius);
      grad.addColorStop(0, `rgba(${accent}, ${glowAlpha.toFixed(3)})`);
      grad.addColorStop(1, "rgba(10, 12, 16, 0)");
      g.fillStyle = grad;
      g.fillRect(0, 0, w, h);

      // Reactive halo rings (voice-synced when speaking, gentle pulse when listening to a human)
      if (mode === "speaking" || presence.participantSpeaking) {
        const ringScale = mode === "speaking" ? 1 + presence.smoothLevel * 0.34 : 1 + breathe * 0.08;
        g.strokeStyle = `rgba(${accent}, ${mode === "speaking" ? 0.42 + presence.smoothLevel * 0.45 : 0.32})`;
        g.lineWidth = mode === "speaking" ? 3 + presence.smoothLevel * 3 : 2;
        g.beginPath();
        g.arc(cx, cy, 92 * ringScale, 0, Math.PI * 2);
        g.stroke();
        if (mode === "speaking") {
          g.strokeStyle = `rgba(${accent}, ${(0.18 + presence.smoothLevel * 0.25).toFixed(3)})`;
          g.lineWidth = 2;
          g.beginPath();
          g.arc(cx, cy, 114 * ringScale, 0, Math.PI * 2);
          g.stroke();
        }
      } else if (mode === "thinking") {
        g.strokeStyle = `rgba(${accent}, 0.65)`;
        g.lineWidth = 3.5;
        g.beginPath();
        g.arc(cx, cy, 98, presence.phase, presence.phase + Math.PI * 0.85);
        g.stroke();
      }

      // Iconic DougBot lime squircle badge + head silhouette from pre-rendered offscreen canvas
      const scale = 1 + presence.smoothLevel * 0.035;
      const drawDim = badgeDim * scale;
      g.drawImage(badgeCanvas, cx - drawDim / 2, cy - drawDim / 2, drawDim, drawDim);

      // Natural blinking white eyes (subtle gaze shift when attentive)
      const lookX = presence.participantSpeaking ? Math.sin(presence.phase * 0.3) * 3 : 0;
      drawEyes(scale, lookX, blinking);

      // Voice-reactive mini waveform bars OR pre-rendered crisp live status pill underneath
      if (mode === "speaking") {
        const bars = 9;
        const gap = 10;
        const startX = cx - ((bars - 1) * gap) / 2;
        g.fillStyle = "#9cfa05";
        for (let i = 0; i < bars; i++) {
          const d = Math.abs(i - (bars - 1) / 2) / ((bars - 1) / 2);
          const waveH =
            6 +
            (1 - d * 0.55) *
              (10 + presence.smoothLevel * 28) *
              (0.55 + 0.45 * Math.sin(presence.phase * 2.2 + i * 0.9));
          roundRect(startX + i * gap - 2.5, pillY - waveH / 2, 5, waveH, 2.5);
          g.fill();
        }
      } else {
        ensurePill(labelText, accent);
        g.drawImage(pillCanvas, cx - pillCanvas.width / 2, pillY - pillCanvas.height / 2);
      }
      return { isAnimated: true, blinking, now };
    };

    const tick = () => {
      if (presenceCam && presenceCam.track.readyState === "ended") {
        timer = 0;
        return;
      }
      const { isAnimated, blinking, now } = draw();
      if (isAnimated) {
        schedule(67);
      } else if (blinking) {
        schedule(Math.min(67, Math.max(16, presence.blinkUntil - now + 4)));
      } else {
        // Throttle idle breathing to 2 FPS (500 ms), waking on time for the next blink.
        const untilBlink = presence.nextBlinkAt - now;
        schedule(untilBlink > 0 && untilBlink < 500 ? Math.max(67, untilBlink) : 500);
      }
    };

    const first = draw();
    const stream = canvas.captureStream(15);
    const track = stream.getVideoTracks()[0]!;
    const nativeSettings = track.getSettings.bind(track);
    track.getSettings = () => ({ ...nativeSettings(), width: w, height: h, frameRate: 15, facingMode: "user" });
    track.applyConstraints = async () => {};
    presenceCam = {
      track,
      timer: 0,
      wake: () => {
        if (presenceCam?.track.readyState !== "ended") tick();
      },
    };
    schedule(first.isAnimated ? 67 : 500);
    return track;
  }
  const devices = MediaDevices.prototype;
  const native = devices.getUserMedia;
  devices.getUserMedia = async function (constraints) {
    if (!constraints?.audio && !constraints?.video) return native.call(this, constraints);
    const stream = new MediaStream();
    if (constraints.audio) {
      if (!(await ensureRunning())) {
        throw new DOMException("Audio context suspended", "NotReadableError");
      }
      stream.addTrack(mic.track.clone());
    }
    if (constraints.video) {
      try {
        stream.addTrack(ensurePresenceCamera().clone());
      } catch {
        const fallback = await native.call(this, { ...constraints, audio: false });
        for (const t of fallback.getVideoTracks()) stream.addTrack(t);
      }
    }
    return stream;
  };
  let speech: { id: string; final: boolean } | null = null;
  type Share = {
    id: string;
    canvas: HTMLCanvasElement;
    draw: CanvasRenderingContext2D;
    fps: number;
    audio: ReturnType<typeof bus> | null;
    stream: MediaStream | null;
    timer: number;
  };
  let share: Share | null = null;
  function stopScreen(id: string) {
    const current = share;
    if (!current || current.id !== id) return false;
    share = null;
    clearInterval(current.timer);
    current.audio?.dispose();
    current.draw.fillStyle = "#000";
    current.draw.fillRect(0, 0, current.canvas.width, current.canvas.height);
    for (const track of current.stream?.getTracks() ?? []) {
      if (track.kind === "video") {
        try {
          (track as CanvasCaptureMediaStreamTrack).requestFrame?.();
        } catch {}
      }
      track.stop();
      try {
        track.dispatchEvent(new Event("ended"));
      } catch {}
    }
    wakePresence();
    return true;
  }
  function checkTracks() {
    if (share?.stream?.getTracks().some((t) => t.readyState === "ended")) stopScreen(share.id);
  }
  devices.getDisplayMedia = async () => {
    const current = share;
    if (!current || current.stream) throw new DOMException("Presentation not armed", "NotAllowedError");
    const stream = current.canvas.captureStream(Math.max(30, current.fps));
    current.stream = stream;
    const video = stream.getVideoTracks()[0]!;
    video.contentHint = "detail";
    // Real Google Meet inspects `displaySurface` and calls `applyConstraints({ frameRate: { min: 30 } })`,
    // which throws OverconstrainedError on a lower-FPS canvas track unless handled here.
    const nativeSettings = video.getSettings.bind(video);
    video.getSettings = () => ({
      ...nativeSettings(),
      displaySurface: current.audio ? "browser" : "monitor",
      width: current.canvas.width,
      height: current.canvas.height,
      frameRate: Math.max(30, current.fps),
    });
    video.applyConstraints = async () => {};
    if (current.audio) {
      const audioTrack = current.audio.track;
      audioTrack.applyConstraints = async () => {};
      stream.addTrack(audioTrack);
    }
    for (const track of stream.getTracks())
      track.addEventListener("ended", () => stopScreen(current.id), { once: true });
    current.timer = window.setInterval(() => {
      checkTracks();
      if (share === current) current.draw.drawImage(current.canvas, 0, 0);
    }, 1000);
    wakePresence();
    return stream;
  };
  const api = {
    documentId,
    ensureRunning,
    startSpeech(id: string, sampleRate = 24000) {
      if (speech || sampleRate !== 24000) return false;
      speech = { id, final: false };
      mic.open();
      wakePresence();
      return true;
    },
    pushSpeechPcm(id: string, base64: string, final = false) {
      if (!speech || speech.id !== id || speech.final) return null;
      const queued = mic.push(base64);
      if (queued >= 0) {
        speech.final = final;
        wakePresence();
      }
      return queued;
    },
    stopSpeech(id: string) {
      if (!speech || speech.id !== id) return false;
      mic.stop();
      speech = null;
      wakePresence();
      return true;
    },
    fadeStopSpeech(id: string, ms = 120) {
      if (!speech || speech.id !== id) return false;
      mic.fadeStop(ms);
      speech = null;
      wakePresence();
      return true;
    },
    setPresence(patch: { mode?: "listening" | "thinking" | "speaking" | "presenting"; participantSpeaking?: boolean }) {
      if (patch.mode) presence.mode = patch.mode;
      if (typeof patch.participantSpeaking === "boolean") presence.participantSpeaking = patch.participantSpeaking;
      wakePresence();
      return true;
    },
    armScreen(id: string, width = 1280, height = 720, fps = 10, audio = false, audioBus = audio) {
      if (share || width < 1 || height < 1 || fps < 1 || width > 1280 || height > 720 || fps > 10) return false;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const draw = canvas.getContext("2d", { alpha: false })!;
      draw.fillStyle = "#101216";
      draw.fillRect(0, 0, width, height);
      draw.fillStyle = "#9cfa05";
      draw.font = "bold 44px sans-serif";
      draw.textAlign = "center";
      draw.fillText("DougBot", width / 2, height / 2);
      const busObj = audioBus ? bus() : null;
      if (busObj) {
        if (audio) busObj.open();
        else busObj.stop();
      }
      share = { id, canvas, draw, fps, audio: busObj, stream: null, timer: 0 };
      return true;
    },
    /** Seamlessly switches what is shown inside the SAME active presentation stream (zero stop/restart flicker). */
    swapScreen(oldId: string, newId: string, width = 1280, height = 720, fps = 10, audio = false) {
      checkTracks();
      const current = share;
      if (!current?.stream || current.id !== oldId) return false;
      if (width < 1 || height < 1 || fps < 1 || width > 1280 || height > 720 || fps > 10) return false;
      if (audio && !current.audio) return false;
      current.audio?.stop();
      if (audio) current.audio?.open();
      current.id = newId;
      current.fps = fps;
      if (current.canvas.width !== width || current.canvas.height !== height) {
        current.canvas.width = width;
        current.canvas.height = height;
      }
      // Blank previous content immediately so a sensitive frame never lingers while the replacement loads.
      current.draw.fillStyle = "#101216";
      current.draw.fillRect(0, 0, current.canvas.width, current.canvas.height);
      return true;
    },
    async pushScreenFrame(id: string, base64: string) {
      checkTracks();
      const current = share;
      if (!current?.stream || current.id !== id) return false;
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      try {
        checkTracks();
        if (current !== share || current.id !== id) return false;
        const cw = current.canvas.width;
        const ch = current.canvas.height;
        current.draw.fillStyle = "#101216";
        current.draw.fillRect(0, 0, cw, ch);
        const scale = Math.min(cw / Math.max(1, bitmap.width), ch / Math.max(1, bitmap.height));
        const dw = Math.max(1, Math.round(bitmap.width * scale));
        const dh = Math.max(1, Math.round(bitmap.height * scale));
        current.draw.drawImage(bitmap, Math.floor((cw - dw) / 2), Math.floor((ch - dh) / 2), dw, dh);
        return true;
      } finally {
        bitmap.close();
      }
    },
    pushScreenPcm(id: string, base64: string) {
      checkTracks();
      return share?.stream && share.id === id && share.audio ? share.audio.push(base64) : null;
    },
    stopScreen,
    getState() {
      checkTracks();
      return {
        documentId,
        speechId: speech?.id ?? null,
        speechQueuedMs: mic.queuedMs(),
        final: speech?.final ?? false,
        screenId: share?.id ?? null,
        presenting: !!share?.stream,
        screenQueuedMs: share?.audio?.queuedMs() ?? 0,
      };
    },
  };
  Object.defineProperty(window, "__dougMedia", { value: api });
  window.addEventListener("pagehide", () => {
    if (presenceCam?.timer) clearTimeout(presenceCam.timer);
    if (speech) api.stopSpeech(speech.id);
    if (share) stopScreen(share.id);
  });
}

export const MEDIA_PRELOAD = `(${installMedia.toString()})();`;
