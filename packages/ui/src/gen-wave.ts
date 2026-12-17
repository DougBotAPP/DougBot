/** A folded sheet of light behind the pixel Doug. Both apps draw the same dots once, then move two
 * impressions of the sheet. No texture download, per-frame drawing or 3D engine. */
export const WAVE_WIDTH = 960;
export const WAVE_HEIGHT = WAVE_WIDTH / 2;
export const WAVE_MS = 5600;

/** The sheet spans the diagonal even on a square. Keep its dots round on portrait and landscape cards. */
export function waveSize(width: number, height: number) {
  const w = Math.round(Math.hypot(width, height) * 1.18);
  return { width: w, height: w / 2 };
}

/** A pass across the frame. The second crest travels on the other diagonal, half a cycle later.
 * The UI thread samples this directly on the phone. The web samples it once for compositor keyframes. */
export function wavePose(phase: number, second: boolean) {
  "worklet";
  const t = (phase + (second ? 0.7 : 0.2)) % 1;
  const p = Math.min(t / 0.8, 1);
  const crest = Math.sin(Math.PI * p);
  const side = second ? -1 : 1;
  return {
    opacity: p === 1 ? 0 : Math.min(1, crest * 1.65),
    angle: side * (28 + 20 * p),
    offset: side * (0.93 - 1.86 * p),
    stretch: 0.7 + 0.4 * crest,
  };
}

/** The Doug glances towards each crest and blinks as it turns away. The still pose looks straight ahead. */
export function waveEyes(phase: number) {
  "worklet";
  const t = (phase * 2) % 1;
  const glance = Math.max(0, Math.min(1, (t - 0.18) * 12, (0.8 - t) * 12));
  return {
    x: phase < 0.5 && glance > 0 ? -glance : glance,
    open: Math.min(1, 0.21 + Math.abs(t - 0.8) * 24),
  };
}

function fold(u: number, v: number) {
  return 0.5 + 0.12 * Math.sin(u * 7 - 0.8) + 0.05 * Math.sin(u * 13 + 1) + 0.36 * v + 0.035 * Math.sin(v * 6 + u * 9);
}

/** Project a grid over a curling surface. Rows bunch up on the far side of the fold. A silver crest
 * catches the light, with a lime rim on the near side and a cool shadow on the far side. */
export function wavePixels(): Uint8ClampedArray<ArrayBuffer> {
  const pixels = new Uint8ClampedArray(WAVE_WIDTH * WAVE_HEIGHT * 4);
  const pitch = 8;
  // A soft reflection under the dots, along the brightest row of the fold.
  for (let x = 0; x < WAVE_WIDTH; x++) {
    const u = x / WAVE_WIDTH;
    const twist = Math.cos(7 * u);
    const mid = fold(u, -0.19 * twist);
    const rim = Math.min(1, u * 10, (1 - u) * 10);
    for (
      let y = Math.max(0, Math.floor((mid - 0.21) * WAVE_HEIGHT));
      y < Math.min(WAVE_HEIGHT, (mid + 0.21) * WAVE_HEIGHT);
      y++
    ) {
      const t = (y / WAVE_HEIGHT - mid) * 4.8;
      const at = (y * WAVE_WIDTH + x) * 4;
      const light = (1 - t * t) ** 3;
      pixels[at] = 179;
      pixels[at + 1] = 219;
      pixels[at + 2] = 218 - 110 * t;
      pixels[at + 3] = 54 * light * rim;
    }
  }
  for (let i = 0; i < WAVE_WIDTH / pitch; i++) {
    const u = ((i + 0.5) * pitch) / WAVE_WIDTH;
    const twist = Math.cos(7 * u);
    const rim = Math.min(1, u * 10, (1 - u) * 10);
    for (let j = -26; j <= 26; j++) {
      const v = j / 26;
      const slope = v + 0.19 * twist;
      const light = Math.exp(-7 * slope * slope);
      const alpha = (1 - v * v) ** 2 * rim * (0.26 + 0.74 * light);
      if (alpha < 0.01) continue;
      const x = u * WAVE_WIDTH + 23 * v * twist;
      const y = WAVE_HEIGHT * fold(u, v);
      const radius = 1.28 + 1.18 * light;
      const lime = Math.exp(-29 * (slope - 0.22) ** 2);
      const r = 126 + 113 * light - 83 * lime;
      const g = 176 + 69 * light + 37 * lime;
      const b = 216 + 26 * light - 161 * lime;
      // One pixel of coverage at the edge for antialiasing, even on a low-density display.
      for (let py = Math.floor(y) - 3; py <= Math.floor(y) + 3; py++) {
        if (py < 0 || py >= WAVE_HEIGHT) continue;
        for (let px = Math.floor(x) - 3; px <= Math.floor(x) + 3; px++) {
          if (px < 0 || px >= WAVE_WIDTH) continue;
          const coverage = radius + 0.5 - Math.sqrt((px + 0.5 - x) ** 2 + (py + 0.5 - y) ** 2);
          if (coverage <= 0) continue;
          const at = (py * WAVE_WIDTH + px) * 4;
          const a = 255 * alpha * Math.min(1, coverage);
          if (a < (pixels[at + 3] ?? 0)) continue;
          pixels[at] = r;
          pixels[at + 1] = g;
          pixels[at + 2] = b;
          pixels[at + 3] = a;
        }
      }
    }
  }
  return pixels;
}
