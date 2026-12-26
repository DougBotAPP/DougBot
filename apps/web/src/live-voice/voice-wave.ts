/*
 * The voice wave (ADR doug-0006): a strip of LED dots along the bottom edge of a call, lit from below by the voices'
 * spectrum. Low pitches sit in the middle and high ones toward the edges, so a voice draws a hill that breathes with it.
 * Only the Doug's colors (docs/design, the identity's tokens): everyone else's voice lights in the Doug's green, one's
 * own in the text's white, mixed column by column; when nobody speaks a dim green ripple runs along the bottom row, so
 * the strip reads as listening, never as broken.
 *
 * Pure numbers and a canvas painter: the calls fold their analysers into bands (`foldBands`), `VoiceWave.tsx` draws them.
 */

/** Bands per voice, from 80 Hz to 7 kHz on a log scale: where speech lives. */
export const WAVE_BANDS = 24;

const LOW_HZ = 80;
const HIGH_HZ = 7000;
/** An analyser's byte under this share of its range is room noise, not a voice. */
const FLOOR = 0.38;

/** Precomputed lift curve (`v ** 1.2` after room-noise floor) for analyser byte values 0..255. */
const BYTE_CURVE = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const v = Math.max(0, (i / 255 - FLOOR) / (1 - FLOOR));
  BYTE_CURVE[i] = v ** 1.2;
}

interface BandTable {
  from: Uint16Array;
  to: Uint16Array;
  gain: Float32Array;
}

const bandTables = new Map<string, BandTable>();
const BAND_TABLE_LIMIT = 16;

function bandTableFor(binsLength: number, sampleRate: number, n: number): BandTable {
  const key = `${binsLength}|${sampleRate}|${n}`;
  let table = bandTables.get(key);
  if (table) return table;
  const per = binsLength / (sampleRate / 2);
  const lo = Math.log(LOW_HZ);
  const span = Math.log(HIGH_HZ) - lo;
  const from = new Uint16Array(n);
  const to = new Uint16Array(n);
  const gain = new Float32Array(n);
  for (let b = 0; b < n; b++) {
    const f = Math.floor(Math.exp(lo + (span * b) / n) * per);
    const t = Math.min(binsLength, Math.max(f + 1, Math.ceil(Math.exp(lo + (span * (b + 1)) / n) * per)));
    from[b] = f;
    to[b] = t;
    gain[b] = 1 + (0.7 * b) / n;
  }
  table = { from, to, gain };
  if (bandTables.size >= BAND_TABLE_LIMIT) {
    const oldest = bandTables.keys().next().value;
    if (oldest !== undefined) bandTables.delete(oldest);
  }
  bandTables.set(key, table);
  return table;
}

/**
 * Folds an analyser's frequency bytes (`getByteFrequencyData`) into `out`'s bands, 0 to 1, keeping the louder of what is
 * there already and this voice: several voices fold into one array.
 */
export function foldBands(bins: ArrayLike<number>, sampleRate: number, out: Float32Array) {
  const n = out.length;
  const { from, to, gain } = bandTableFor(bins.length, sampleRate, n);
  for (let b = 0; b < n; b++) {
    const start = from[b] ?? 0;
    const end = to[b] ?? 0;
    let peak = 0;
    for (let i = start; i < end; i++) {
      const val = bins[i] ?? 0;
      if (val > peak) peak = val;
    }
    const curved =
      (peak | 0) === peak && peak >= 0 && peak <= 255
        ? (BYTE_CURVE[peak] ?? 0)
        : Math.max(0, (peak / 255 - FLOOR) / (1 - FLOOR)) ** 1.2;
    // A voice's highs are quieter than its lows: lifted a little, so the edges move too.
    const lifted = Math.min(1, curved * (gain[b] ?? 1));
    if (lifted > (out[b] ?? 0)) out[b] = lifted;
  }
}

/** Band value for column `c` of `cols`, mirrored: the middle column reads the lowest band, the edges the highest. */
export function columnValue(bands: Float32Array, c: number, cols: number) {
  if (cols <= 1) return bands[0] ?? 0;
  const half = (cols - 1) / 2;
  const at = (Math.abs(c - half) / half) * (bands.length - 1);
  const i = Math.floor(at);
  const f = at - i;
  return (bands[i] ?? 0) * (1 - f) + (bands[Math.min(bands.length - 1, i + 1)] ?? 0) * f;
}

/** Up at once, down slowly: the dots don't flicker between syllables. */
export function settle(was: number, now: number) {
  return now > was ? was + (now - was) * 0.6 : was * 0.86;
}

export type Rgb = readonly [number, number, number];

/** A CSS color as the browser computes it (`#9cfa05`, `#abc`, `rgb(…)`), or null. */
export function rgbOf(color: string): Rgb | null {
  const c = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((h) => h + h).join("") : hex;
    return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16)) as unknown as Rgb;
  }
  const parts = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(c);
  return parts ? [Number(parts[1]), Number(parts[2]), Number(parts[3])] : null;
}

/** `a` toward `b` by `t`, 0 to 1. */
function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export interface WaveLook {
  /** Distance between dots, CSS pixels. */
  pitch: number;
  /** An unlit dot's color. */
  off: string;
  /** Everyone else's voice and the ripple: the Doug's green. */
  them: Rgb;
  /** One's own voice: the text's color. */
  me: Rgb;
  /** No ripple when nobody speaks (reduced motion). */
  still: boolean;
}

const ALPHA_BUCKETS = 16;
const COLOR_BUCKETS = 4;
const TOTAL_BUCKETS = ALPHA_BUCKETS * COLOR_BUCKETS;
/** Precomputed Gaussian falloff LUT (0..1 -> 1..exp(-2)) for crest & glow luminance shaping. */
const GAUSSIAN_SIZE = 64;
const GAUSSIAN_LUT = new Float32Array(GAUSSIAN_SIZE);
for (let i = 0; i < GAUSSIAN_SIZE; i++) {
  const d = i / (GAUSSIAN_SIZE - 1);
  GAUSSIAN_LUT[i] = Math.exp(-2 * d * d);
}

function makeOffscreenCanvas(w: number, h: number): OffscreenCanvas | HTMLCanvasElement | null {
  if (w <= 0 || h <= 0) return null;
  if (typeof OffscreenCanvas === "function") {
    try {
      return new OffscreenCanvas(w, h);
    } catch {
      // Fall through to HTMLCanvasElement.
    }
  }
  if (typeof document !== "undefined") {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return c;
  }
  return null;
}

/** Keeps each column's level between frames and paints them: crisp dots on `dots`, the lit ones again on `glow`. */
export class WavePainter {
  private me = new Float32Array(0);
  private them = new Float32Array(0);
  private colI = new Uint16Array(0);
  private colNext = new Uint16Array(0);
  private colF = new Float32Array(0);
  private cosC = new Float32Array(0);
  private sinC = new Float32Array(0);
  private colBands = 0;

  // Cached static unlit LED matrix (rendered once per resize / color change).
  private offCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private offKey = "";

  // Cached quantized palette strings (`COLOR_BUCKETS * ALPHA_BUCKETS`), zero per-frame string allocations.
  private paletteKey = "";
  private palette: string[] = new Array(TOTAL_BUCKETS);

  // Reusable per-bucket coordinate lists (xy pairs), zero per-frame allocations.
  private bucketCoords: Float32Array[] = Array.from({ length: TOTAL_BUCKETS }, () => new Float32Array(64));
  private bucketCounts = new Int32Array(TOTAL_BUCKETS);

  private ensureColumns(cols: number, bandsLen: number) {
    if (this.me.length === cols && this.colBands === bandsLen) return;
    if (this.me.length !== cols) {
      this.me = new Float32Array(cols);
      this.them = new Float32Array(cols);
      this.cosC = new Float32Array(cols);
      this.sinC = new Float32Array(cols);
      for (let c = 0; c < cols; c++) {
        this.cosC[c] = Math.cos(c * 0.32);
        this.sinC[c] = Math.sin(c * 0.32);
      }
    }
    this.colBands = bandsLen;
    this.colI = new Uint16Array(cols);
    this.colNext = new Uint16Array(cols);
    this.colF = new Float32Array(cols);
    const half = cols <= 1 ? 1 : (cols - 1) / 2;
    const last = Math.max(0, bandsLen - 1);
    for (let c = 0; c < cols; c++) {
      const at = cols <= 1 ? 0 : (Math.abs(c - half) / half) * last;
      const i = Math.floor(at);
      this.colI[c] = i;
      this.colNext[c] = Math.min(last, i + 1);
      this.colF[c] = at - i;
    }
  }

  private ensurePalette(me: Rgb, them: Rgb) {
    const key = `${me[0]},${me[1]},${me[2]}|${them[0]},${them[1]},${them[2]}`;
    if (this.paletteKey === key) return;
    this.paletteKey = key;
    for (let cb = 0; cb < COLOR_BUCKETS; cb++) {
      const share = cb / (COLOR_BUCKETS - 1);
      const base = mix(me, them, share);
      for (let ab = 0; ab < ALPHA_BUCKETS; ab++) {
        const frac = (ab + 0.5) / ALPHA_BUCKETS;
        // Brighter toward the crest using the precomputed Gaussian LUT.
        const gIdx = Math.min(GAUSSIAN_SIZE - 1, Math.floor((1 - frac) * (GAUSSIAN_SIZE - 1)));
        const crestBoost = 0.22 * (GAUSSIAN_LUT[gIdx] ?? 0);
        const [r1, g1, b1] = mix(base, [255, 255, 255], crestBoost);
        const alpha = 0.04 + (ab / (ALPHA_BUCKETS - 1)) * 0.96;
        this.palette[cb * ALPHA_BUCKETS + ab] =
          `rgb(${Math.round(r1)} ${Math.round(g1)} ${Math.round(b1)} / ${alpha.toFixed(2)})`;
      }
    }
  }

  private ensureOffMatrix(
    width: number,
    height: number,
    ratio: number,
    cols: number,
    rows: number,
    x0: number,
    y0: number,
    pitch: number,
    r: number,
    offColor: string,
  ): OffscreenCanvas | HTMLCanvasElement | null {
    const cw = Math.round(width * ratio);
    const ch = Math.round(height * ratio);
    const key = `${cw}x${ch}|${ratio}|${pitch}|${offColor}`;
    if (this.offKey === key && this.offCanvas) return this.offCanvas;
    const canvas = makeOffscreenCanvas(cw, ch);
    if (!canvas) return null;
    const g = canvas.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!g) return null;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    g.fillStyle = offColor;
    g.beginPath();
    for (let c = 0; c < cols; c++) {
      const x = x0 + c * pitch;
      for (let row = 0; row < rows; row++) {
        const y = y0 - row * pitch;
        g.moveTo(x + r, y);
        g.arc(x, y, r, 0, Math.PI * 2);
      }
    }
    g.fill();
    this.offCanvas = canvas;
    this.offKey = key;
    return canvas;
  }

  private pushDot(bucket: number, x: number, y: number) {
    const n = this.bucketCounts[bucket] ?? 0;
    let buf = this.bucketCoords[bucket];
    if (!buf) {
      buf = new Float32Array(64);
      this.bucketCoords[bucket] = buf;
    }
    const pos = n * 2;
    if (pos + 2 > buf.length) {
      const grown = new Float32Array(buf.length * 2);
      grown.set(buf);
      buf = grown;
      this.bucketCoords[bucket] = buf;
    }
    buf[pos] = x;
    buf[pos + 1] = y;
    this.bucketCounts[bucket] = n + 1;
  }

  paint(
    dots: CanvasRenderingContext2D,
    glow: CanvasRenderingContext2D | null,
    size: { width: number; height: number; ratio: number },
    meBands: Float32Array,
    themBands: Float32Array,
    look: WaveLook,
    time: number,
  ) {
    const { width, height, ratio } = size;
    const pitch = look.pitch;
    const cols = Math.max(1, Math.floor(width / pitch));
    const rows = Math.max(1, Math.floor(height / pitch));
    this.ensureColumns(cols, Math.max(1, meBands.length));
    this.ensurePalette(look.me, look.them);

    const x0 = (width - (cols - 1) * pitch) / 2;
    const y0 = height - pitch / 2;
    const r = Math.max(1, pitch * 0.2);

    // Paint the static unlit matrix from cache (1 drawImage per frame instead of cols*rows arc() calls).
    const offBmp = this.ensureOffMatrix(width, height, ratio, cols, rows, x0, y0, pitch, r, look.off);
    if (offBmp && typeof dots.drawImage === "function") {
      dots.setTransform(1, 0, 0, 1, 0, 0);
      dots.clearRect(0, 0, Math.round(width * ratio), Math.round(height * ratio));
      dots.drawImage(offBmp, 0, 0);
      dots.setTransform(ratio, 0, 0, ratio, 0, 0);
    } else {
      dots.setTransform(ratio, 0, 0, ratio, 0, 0);
      dots.clearRect(0, 0, width, height);
      dots.fillStyle = look.off;
      dots.beginPath();
      for (let c = 0; c < cols; c++) {
        const x = x0 + c * pitch;
        for (let row = 0; row < rows; row++) {
          const y = y0 - row * pitch;
          dots.moveTo(x + r, y);
          dots.arc(x, y, r, 0, Math.PI * 2);
        }
      }
      dots.fill();
    }

    if (glow) {
      const gx = glow.canvas && width > 0 ? glow.canvas.width / width : ratio;
      const gy = glow.canvas && height > 0 ? glow.canvas.height / height : ratio;
      glow.setTransform(gx, 0, 0, gy, 0, 0);
      glow.clearRect(0, 0, width, height);
    }

    this.bucketCounts.fill(0);
    const t = look.still ? 0 : time / 1000;
    const phase = t * 2.2;
    const sinP = look.still ? 0 : Math.sin(phase);
    const cosP = look.still ? 1 : Math.cos(phase);
    const colI = this.colI;
    const colNext = this.colNext;
    const colF = this.colF;
    const cosC = this.cosC;
    const sinC = this.sinC;

    for (let c = 0; c < cols; c++) {
      const i = colI[c] ?? 0;
      const nxt = colNext[c] ?? 0;
      const f = colF[c] ?? 0;
      const f1 = 1 - f;
      const meNow = (meBands[i] ?? 0) * f1 + (meBands[nxt] ?? 0) * f;
      const themNow = (themBands[i] ?? 0) * f1 + (themBands[nxt] ?? 0) * f;
      const me = settle(this.me[c] ?? 0, meNow);
      const them = settle(this.them[c] ?? 0, themNow);
      this.me[c] = me;
      this.them[c] = them;
      const voice = me > them ? me : them;
      // Listening: a dim ripple along the bottom row that the voice takes over as it rises.
      const ripple = look.still ? 0.5 : 0.5 + 0.5 * (sinP * (cosC[c] ?? 1) - cosP * (sinC[c] ?? 0));
      const idle = Math.max(0, 1 - voice * 4) * ripple * 0.55;
      const lit = voice * rows;
      if (lit < 0.05 && idle < 0.02) continue;

      const sum = me + them;
      const share = sum > 0.001 ? them / sum : 1;
      const cb = Math.min(COLOR_BUCKETS - 1, Math.round(share * (COLOR_BUCKETS - 1)));
      const cbOff = cb * ALPHA_BUCKETS;
      const x = x0 + c * pitch;
      const top = Math.min(rows, Math.max(1, Math.ceil(lit)));
      for (let row = 0; row < top; row++) {
        const partial = Math.min(1, lit - row);
        const alpha = row === 0 ? (idle > partial ? idle : partial) : partial;
        if (alpha < 0.04) continue;
        const ab = Math.min(ALPHA_BUCKETS - 1, Math.floor(((alpha - 0.04) / 0.96) * ALPHA_BUCKETS));
        this.pushDot(cbOff + ab, x, y0 - row * pitch);
      }
    }

    const dr = r * 1.15;
    const dSize = dr * 2;
    const gr = r * 2.6;
    const gSize = gr * 2;

    for (let b = 0; b < TOTAL_BUCKETS; b++) {
      const count = this.bucketCounts[b] ?? 0;
      if (count === 0) continue;
      const coords = this.bucketCoords[b];
      if (!coords) continue;
      const fill = this.palette[b] ?? look.off;
      dots.fillStyle = fill;
      dots.beginPath();
      for (let i = 0; i < count; i++) {
        const idx = i * 2;
        dots.rect((coords[idx] ?? 0) - dr, (coords[idx + 1] ?? 0) - dr, dSize, dSize);
      }
      dots.fill();
      if (glow) {
        glow.fillStyle = fill;
        glow.beginPath();
        for (let i = 0; i < count; i++) {
          const idx = i * 2;
          glow.rect((coords[idx] ?? 0) - gr, (coords[idx + 1] ?? 0) - gr, gSize, gSize);
        }
        glow.fill();
      }
    }
  }
}
