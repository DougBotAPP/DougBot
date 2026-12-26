export { WAVE_HEIGHT, WAVE_MS, WAVE_WIDTH, waveEyes, wavePixels, wavePose, waveSize } from "./gen-wave";

/**
 * A generated picture's wait and arrival (docs/adr/doug-0011-media-generation.md, addendum 2026-12-08), pure, for the
 * web's canvas and the phone alike: the Doug in pixels on a grid of cells, lit in lime above a wave while the
 * picture is made, the words "GERANDO SUA IMAGEM" in a pixel font under it, and the picture arriving in four ordered
 * dither passes (two tones, four greys, a short palette, a finer one) before the photo itself.
 *
 * The identity draws the Doug in glass (`PIXEL_ART` false in `brand/doug.ts`): this wait is the one place it is drawn
 * in pixels, so it reads as the same grid the picture then arrives on.
 */

/** Approximate durations used by the thin progress bar in live and saved replies. */
export const GEN_EXPECTED_MS = { image: 25_000, video: 180_000 } as const;

/** Tones the scene paints with: each app maps them to its colors (`GEN_TONES`). */
export type GenTone = "halo" | "lime" | "head" | "words";
/** Paints one cell: x, y, width and height in the canvas's own pixels. */
export type GenPaint = (tone: GenTone, x: number, y: number, w: number, h: number) => void;

/** The tones as CSS colors, on the card's dark ground (the card is dark in both themes). */
export const GEN_TONES: Record<GenTone, string> = {
  halo: "rgba(223,229,234,0.32)",
  lime: "#9cfa05",
  head: "#0d0d0f",
  words: "rgba(223,229,234,0.92)",
};
/** The card's ground behind the picture, and the light line a sweeping pass draws on its edge. */
export const GEN_GROUND = "rgb(22,25,28)";
export const GEN_SWEEP_LINE = "rgba(240,244,247,0.7)";

const GROUND = [22, 25, 28] as const;
const LIGHT = [223, 229, 234] as const;

/** The 4×4 ordered dither's thresholds, each in the middle of its sixteenth. */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
export function bayer(x: number, y: number): number {
  return BAYER[(y & 3) * 4 + (x & 3)] ?? 0.5;
}

/**
 * The Doug's mark read onto 22 by 22 cells: `l` its square in lime, `h` its head, `e` its eyes (two upright pills of
 * 2 by 4 cells, one either side of the middle), `.` nothing.
 */
export const DOUG_PIXELS: readonly string[] = [
  "......................",
  "...llllllllllllllll...",
  "..llllllllllllllllll..",
  ".llllllllllhhhlllllll.",
  ".llllllllhhhhhhhlllll.",
  ".lllllllhhhhhhhhhllll.",
  ".lllllllllhhhhhhhllll.",
  ".llllllllhhhhhhhhhlll.",
  ".lllllhhhhhhhhhhhhlll.",
  ".llllhhhhhhhhhhhhhlll.",
  ".lllhhhhhhhhhhhhhhlll.",
  ".lllhhheehhhheehhhlll.",
  ".lllhhheehhhheehhhlll.",
  ".lllhhheehhhheehhhlll.",
  ".lllhhheehhhheehhhlll.",
  ".lllhhhhhhhhhhhhhhlll.",
  ".llllhhhhhhhhhhhhllll.",
  ".lllllhhhhhhhhhhlllll.",
  ".lllllllhhhhhhlllllll.",
  "..llllllllllllllllll..",
  "...llllllllllllllll...",
  "......................",
];
export const DOUG_CELLS = DOUG_PIXELS.length;

/** The cells of one kind (`l`, `h` or `e`), as [column, row]. */
export function dougCells(kind: "l" | "h" | "e"): [number, number][] {
  const out: [number, number][] = [];
  DOUG_PIXELS.forEach((row, j) => {
    for (let i = 0; i < row.length; i++) if (row[i] === kind) out.push([i, j]);
  });
  return out;
}

/** A 5×7 pixel font: capitals, the marks other languages put over or under them, and a few signs. */
const FONT: Record<string, readonly string[]> = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01111", "10000", "10000", "10011", "10001", "10001", "01111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  ".": ["00000", "00000", "00000", "00000", "00000", "00000", "00100"],
  "'": ["00100", "00100", "01000", "00000", "00000", "00000", "00000"],
  "-": ["00000", "00000", "00000", "01110", "00000", "00000", "00000"],
  "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
  "#": ["01010", "11111", "01010", "01010", "11111", "01010", "00000"],
  "%": ["11001", "11010", "00010", "00100", "01000", "01011", "10011"],
  "&": ["01100", "10010", "10100", "01000", "10101", "10010", "01101"],
  "*": ["00000", "10101", "01110", "11111", "01110", "10101", "00000"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
  "?": ["01110", "10001", "00001", "00110", "00100", "00000", "00100"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "<": ["00010", "00100", "01000", "10000", "01000", "00100", "00010"],
  ">": ["01000", "00100", "00010", "00001", "00010", "00100", "01000"],
};
/** The marks a letter may carry (Unicode's combining marks), as cells over row 0 or under row 6. */
const MARKS: Record<string, readonly [number, number][]> = {
  "̀": [
    [1, -3],
    [2, -2],
  ],
  "́": [
    [2, -2],
    [3, -3],
  ],
  "̂": [
    [1, -2],
    [2, -3],
    [3, -2],
  ],
  "̃": [
    [1, -2],
    [2, -3],
    [3, -2],
    [4, -3],
  ],
  "̆": [
    [1, -3],
    [2, -2],
    [3, -3],
  ],
  "̇": [[2, -2]],
  "̈": [
    [1, -2],
    [3, -2],
  ],
  "̌": [
    [1, -3],
    [2, -2],
    [3, -3],
  ],
  "̧": [
    [2, 7],
    [1, 8],
  ],
  "̨": [
    [3, 7],
    [4, 8],
  ],
};

/** Letters 6 font pixels apart: 5 of the letter and 1 of air. */
export const GEN_ADVANCE = 6;
function glyphCells(rows: readonly string[]): [number, number][] {
  const out: [number, number][] = [];
  rows.forEach((row, j) => {
    for (let i = 0; i < row.length; i++) if (row[i] === "1") out.push([i, j]);
  });
  return out;
}
const DOT_CELLS = glyphCells(FONT["."] ?? []);

/** One letter of the words: its cells, or none for a space. */
export type PixelChar = readonly [number, number][];

/**
 * Words in the pixel font, in capitals, a letter's marks drawn with it. Null when a letter isn't in the font (a script
 * other than the Latin one): the apps then write the words in the kit's own type.
 */
export function pixelWords(text: string): PixelChar[] | null {
  const out: PixelChar[] = [];
  let current: [number, number][] | null = null;
  for (const ch of text.toUpperCase().normalize("NFD")) {
    const mark = MARKS[ch];
    if (mark) {
      if (!current) return null;
      current.push(...mark);
      continue;
    }
    if (ch === " ") {
      current = null;
      out.push([]);
      continue;
    }
    const rows = FONT[ch];
    if (!rows) return null;
    current = glyphCells(rows);
    out.push(current);
  }
  return out;
}

/** The words' width in font pixels, with room for the three dots after them, so they never move as the dots count. */
export function pixelWordsWidth(words: readonly PixelChar[]): number {
  return (words.length + 3) * GEN_ADVANCE - 1;
}

/** The Doug's size and the words' type, in screen points, on a card of `GEN_SCENE_FULL` points or more. */
export const GEN_SCENE = {
  /** One cell of the Doug. */
  cell: 2.6,
  /** One pixel of the words' font. */
  fontPx: 1.7,
  /** From the Doug's foot to the words' top. */
  wordsGap: 16,
  /** The Doug's middle, as a share of the picture's height. */
  middle: 0.42,
} as const;

/** The card's shorter side, in screen points, from which the scene shows at its full size. */
export const GEN_SCENE_FULL = 400;
/** The smallest the scene gets on a small card: the words still read as letters. */
export const GEN_SCENE_MIN = 0.7;

/**
 * How large the scene is drawn on a card `width` by `height` screen points: whole on a large card, smaller with a
 * smaller one (a phone, a short window), so the Doug and the words keep their share of the picture.
 */
export function genSceneScale(width: number, height: number): number {
  const side = Math.min(width, height);
  if (!(side > 0)) return 1;
  return Math.max(GEN_SCENE_MIN, Math.min(1, side / GEN_SCENE_FULL));
}

/** Where the Doug stands in a picture `width` by `height` canvas pixels, `unit` canvas pixels to a screen point. */
export function dougPlace(width: number, height: number, unit: number) {
  const cell = Math.max(2, Math.round(GEN_SCENE.cell * unit));
  const size = DOUG_CELLS * cell;
  const x = Math.round((width - size) / 2);
  const y = Math.round(height * GEN_SCENE.middle - size / 2);
  // Two 2×4 eyes in the 8×4 box marked with e's in DOUG_PIXELS.
  const eyes = { left: x + 7 * cell, top: y + 11 * cell, cell };
  return { cell, size, x, y, eyes, wordsY: y + size + Math.round(GEN_SCENE.wordsGap * unit) };
}

/** Static foreground. Keep the eyes separate so a glance never redraws the mark or its caption. */
export function paintWaiting(
  paint: GenPaint,
  o: { width: number; height: number; unit: number; words: readonly PixelChar[] | null },
) {
  const { width, height, unit } = o;
  const { cell, x, y, eyes, wordsY } = dougPlace(width, height, unit);
  const half = DOUG_CELLS / 2;
  const dot = Math.max(1, cell * 0.35);
  // Only visit the halo, independent of the size and pixel density of the card.
  for (let j = -DOUG_CELLS; j < DOUG_CELLS; j++) {
    for (let i = -DOUG_CELLS; i < DOUG_CELLS; i++) {
      const d = Math.hypot(i + 0.5, j + 0.5) / half;
      if (d >= 1.02 && (2 - d) * 0.68 > bayer(i, j))
        paint("halo", x + (i + half + 0.5) * cell - dot / 2, y + (j + half + 0.5) * cell - dot / 2, dot, dot);
    }
  }
  DOUG_PIXELS.forEach((row, j) => {
    for (let i = 0; i < row.length; i++) {
      if (row[i] !== ".") paint(row[i] === "l" ? "lime" : "head", x + i * cell, y + j * cell, cell, cell);
    }
  });
  if (o.words) {
    const cols = pixelWordsWidth(o.words);
    const px = Math.min(GEN_SCENE.fontPx * unit, (width * 0.85) / cols);
    const start = (width - cols * px) / 2;
    const s = Math.max(1, px - 0.32);
    [...o.words, DOT_CELLS, DOT_CELLS, DOT_CELLS].forEach((cells, k) => {
      for (const [i, j] of cells) paint("words", start + (k * GEN_ADVANCE + i) * px, wordsY + j * px, s, s);
    });
  }
  return eyes;
}

/** The four passes before the photo, each in cells half the last one's size (columns across the picture). */
export const REVEAL_PASSES = [
  { kind: "bit", cols: 30 },
  { kind: "grey", cols: 60 },
  { kind: "few", cols: 120 },
  { kind: "many", cols: 240 },
] as const;
export type RevealKind = (typeof REVEAL_PASSES)[number]["kind"];

/** The passes' rows for a picture of this shape. */
export function passRows(cols: number, width: number, height: number): number {
  return Math.max(1, Math.round((cols * height) / Math.max(1, width)));
}

const ditherHist = new Uint32Array(256);
let ditherLight = new Float32Array(0);

/** Finds exact 2nd and 98th percentile values of `light[0..count)` via 256-bin histogram + sorting only target bin(s). */
function lightBounds(light: Float32Array, count: number, outOfRange: boolean): [number, number] {
  if (count <= 0) return [0, 255];
  const loIdx = Math.floor(count * 0.02);
  const hiIdx = Math.floor(count * 0.98);
  if (outOfRange) {
    const sorted = Float32Array.from(light.subarray(0, count)).sort();
    return [sorted[loIdx] ?? 0, sorted[hiIdx] ?? 255];
  }
  let loBin = 0;
  let loOff = loIdx;
  let acc = 0;
  for (let b = 0; b < 256; b++) {
    const c = ditherHist[b] as number;
    if (acc + c > loIdx) {
      loBin = b;
      loOff = loIdx - acc;
      break;
    }
    acc += c;
  }
  let hiBin = loBin;
  let hiOff = hiIdx - acc;
  for (let b = loBin; b < 256; b++) {
    const c = ditherHist[b] as number;
    if (acc + c > hiIdx) {
      hiBin = b;
      hiOff = hiIdx - acc;
      break;
    }
    acc += c;
  }
  if (loBin === hiBin) {
    const len = ditherHist[loBin] as number;
    const buf = new Float32Array(len);
    let k = 0;
    let first = 0;
    let same = true;
    for (let n = 0; n < count; n++) {
      const lv = light[n] as number;
      if ((lv | 0) === loBin) {
        if (k === 0) first = lv;
        else if (lv !== first) same = false;
        buf[k++] = lv;
      }
    }
    if (same) return [first, first];
    buf.sort();
    return [buf[loOff] ?? 0, buf[hiOff] ?? 255];
  }
  const loBuf = new Float32Array(ditherHist[loBin] as number);
  const hiBuf = new Float32Array(ditherHist[hiBin] as number);
  let lk = 0;
  let hk = 0;
  let loFirst = 0;
  let hiFirst = 0;
  let loSame = true;
  let hiSame = true;
  for (let n = 0; n < count; n++) {
    const lv = light[n] as number;
    const b = lv | 0;
    if (b === loBin) {
      if (lk === 0) loFirst = lv;
      else if (lv !== loFirst) loSame = false;
      loBuf[lk++] = lv;
    } else if (b === hiBin) {
      if (hk === 0) hiFirst = lv;
      else if (lv !== hiFirst) hiSame = false;
      hiBuf[hk++] = lv;
    }
  }
  let lo = loFirst;
  if (!loSame) {
    loBuf.sort();
    lo = loBuf[loOff] ?? 0;
  }
  let hi = hiFirst;
  if (!hiSame) {
    hiBuf.sort();
    hi = hiBuf[hiOff] ?? 255;
  }
  return [lo, hi];
}

/**
 * One pass of a picture already sampled to `cols` by `rows` cells (RGBA, row by row): two tones, four greys, or the
 * cells' own colors with their light stepped (3 or 6 steps), all through the ordered dither. The levels come from the
 * picture itself (its 2nd to 98th percentile), so a night photo still reads in two tones.
 */
export function ditherPass(
  rgba: ArrayLike<number>,
  cols: number,
  rows: number,
  kind: RevealKind,
): Uint8ClampedArray<ArrayBuffer> {
  const count = cols * rows;
  let light: Float32Array;
  if (count <= 65_536) {
    if (ditherLight.length < count) ditherLight = new Float32Array(count);
    light = ditherLight;
  } else {
    light = new Float32Array(count);
  }
  ditherHist.fill(0);
  let outOfRange = false;
  const byteRgba = rgba instanceof Uint8ClampedArray && rgba.length >= count * 4;
  if (byteRgba) {
    for (let n = 0, k = 0; n < count; n++, k += 4) {
      const lv = Math.fround(
        0.3 * (rgba[k] as number) + 0.59 * (rgba[k + 1] as number) + 0.11 * (rgba[k + 2] as number),
      );
      light[n] = lv;
      const bin = lv | 0;
      ditherHist[bin] = (ditherHist[bin] as number) + 1;
    }
  } else {
    for (let n = 0, k = 0; n < count; n++, k += 4) {
      light[n] = 0.3 * (rgba[k] ?? 0) + 0.59 * (rgba[k + 1] ?? 0) + 0.11 * (rgba[k + 2] ?? 0);
      const lv = light[n] as number;
      if (lv >= 0 && lv <= 255) {
        const bin = lv | 0;
        ditherHist[bin] = (ditherHist[bin] as number) + 1;
      } else {
        outOfRange = true;
      }
    }
  }
  const [lo, hi] = lightBounds(light, count, outOfRange);
  const span = Math.max(1, hi - lo);
  const steps = kind === "bit" ? 1 : kind === "many" ? 6 : 3;
  const out = new Uint8ClampedArray(count * 4);
  if (kind === "bit") {
    for (let j = 0; j < rows; j++) {
      const bRow = (j & 3) * 4;
      const nRow = j * cols;
      for (let i = 0; i < cols; i++) {
        const n = nRow + i;
        const l = Math.max(0, Math.min(1, ((light[n] as number) - lo) / span));
        const q = Math.min(steps, Math.floor(l * steps + (BAYER[bRow + (i & 3)] as number))) / steps;
        const k = n * 4;
        const c = q ? LIGHT : GROUND;
        out[k] = c[0];
        out[k + 1] = c[1];
        out[k + 2] = c[2];
        out[k + 3] = 255;
      }
    }
  } else if (kind === "grey") {
    for (let j = 0; j < rows; j++) {
      const bRow = (j & 3) * 4;
      const nRow = j * cols;
      for (let i = 0; i < cols; i++) {
        const n = nRow + i;
        const l = Math.max(0, Math.min(1, ((light[n] as number) - lo) / span));
        const q = Math.min(steps, Math.floor(l * steps + (BAYER[bRow + (i & 3)] as number))) / steps;
        const k = n * 4;
        const v = 22 + q * 210;
        out[k] = v;
        out[k + 1] = v + 4;
        out[k + 2] = v + 8;
        out[k + 3] = 255;
      }
    }
  } else if (byteRgba) {
    for (let j = 0; j < rows; j++) {
      const bRow = (j & 3) * 4;
      const nRow = j * cols;
      for (let i = 0; i < cols; i++) {
        const n = nRow + i;
        const lv = light[n] as number;
        const l = Math.max(0, Math.min(1, (lv - lo) / span));
        const q = Math.min(steps, Math.floor(l * steps + (BAYER[bRow + (i & 3)] as number))) / steps;
        const k = n * 4;
        // The cell keeps its own colour; only its light is stepped.
        const f = (lo + q * span) / Math.max(1, lv);
        out[k] = (rgba[k] as number) * f;
        out[k + 1] = (rgba[k + 1] as number) * f;
        out[k + 2] = (rgba[k + 2] as number) * f;
        out[k + 3] = 255;
      }
    }
  } else {
    for (let j = 0; j < rows; j++) {
      const bRow = (j & 3) * 4;
      const nRow = j * cols;
      for (let i = 0; i < cols; i++) {
        const n = nRow + i;
        const lv = light[n] as number;
        const l = Math.max(0, Math.min(1, (lv - lo) / span));
        const q = Math.min(steps, Math.floor(l * steps + (BAYER[bRow + (i & 3)] as number))) / steps;
        const k = n * 4;
        const f = (lo + q * span) / Math.max(1, lv);
        out[k] = (rgba[k] ?? 0) * f;
        out[k + 1] = (rgba[k + 1] ?? 0) * f;
        out[k + 2] = (rgba[k + 2] ?? 0) * f;
        out[k + 3] = 255;
      }
    }
  }
  return out;
}

/** The arrival's beats: the first pass opening from the Doug in a circle, then each next pass sweeping down and holding. */
export const REVEAL_MS = { open: 180, sweep: 320, hold: 110 } as const;
/** The whole arrival, open to photo. */
export const REVEAL_TOTAL_MS = REVEAL_MS.open + REVEAL_PASSES.length * (REVEAL_MS.sweep + REVEAL_MS.hold);
/** With Reduce Motion, the photo fades in instead. */
export const REVEAL_FADE_MS = 150;

export const easeInOut = (x: number): number => (x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2);

/**
 * The arrival at `ms`: the first pass opening (`open`, 0 to 1, eased), a sweep (layer `from` under, layer `from + 1`
 * shown down to `edge`, 0 to 1, eased; layers 0 to 3 the passes, 4 the photo; `line` while it moves), or done.
 */
export type RevealFrame =
  | { phase: "open"; open: number }
  | { phase: "sweep"; from: number; edge: number; line: boolean }
  | { phase: "done" };
export function revealAt(ms: number): RevealFrame {
  if (ms < REVEAL_MS.open) return { phase: "open", open: easeInOut(Math.max(0, ms) / REVEAL_MS.open) };
  const beat = REVEAL_MS.sweep + REVEAL_MS.hold;
  const k = (ms - REVEAL_MS.open) / beat;
  const from = Math.floor(k);
  if (from >= REVEAL_PASSES.length) return { phase: "done" };
  const f = ((k - from) * beat) / REVEAL_MS.sweep;
  return { phase: "sweep", from, edge: easeInOut(Math.min(1, f)), line: f < 1 };
}

/**
 * How far the bar under a picture being made has gone after `elapsedMs`: near 0.8 at the time one usually takes,
 * creeping on after it, never full (the service tells no progress).
 */
export function waitProgress(elapsedMs: number, expectedMs: number): number {
  return 0.9 * (1 - Math.exp(-Math.max(0, elapsedMs) / (expectedMs / 1.6)));
}
