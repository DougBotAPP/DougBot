import { describe, expect, test } from "bun:test";
import { columnValue, foldBands, rgbOf, settle, WAVE_BANDS, WavePainter } from "../src/live-voice/voice-wave";

const RATE = 48_000;
const BINS = 512;
/** An analyser's bytes with one tone at `hz`, `level` of 255 there and silence around it. */
function tone(hz: number, level: number) {
  const bins = new Uint8Array(BINS);
  bins[Math.round((hz / (RATE / 2)) * BINS)] = level;
  return bins;
}

describe("the voice wave", () => {
  test("silence and room noise light nothing", () => {
    const out = new Float32Array(WAVE_BANDS);
    foldBands(new Uint8Array(BINS).fill(80), RATE, out);
    expect(Math.max(...out)).toBe(0);
  });

  test("a low voice lights the low bands, a high one the high bands", () => {
    const low = new Float32Array(WAVE_BANDS);
    foldBands(tone(150, 230), RATE, low);
    const high = new Float32Array(WAVE_BANDS);
    foldBands(tone(5000, 230), RATE, high);
    const peak = (a: Float32Array) => a.indexOf(Math.max(...a));
    expect(peak(low)).toBeLessThan(5);
    expect(peak(high)).toBeGreaterThan(WAVE_BANDS - 6);
  });

  test("voices fold into one array by the louder", () => {
    const out = new Float32Array(WAVE_BANDS);
    foldBands(tone(150, 250), RATE, out);
    const loud = Math.max(...out);
    foldBands(tone(150, 160), RATE, out);
    expect(Math.max(...out)).toBe(loud);
  });

  test("the middle column reads the lowest band and the edges the highest", () => {
    const bands = new Float32Array(WAVE_BANDS).map((_, i) => i / (WAVE_BANDS - 1));
    expect(columnValue(bands, 50, 101)).toBe(0);
    expect(columnValue(bands, 0, 101)).toBeCloseTo(1);
    expect(columnValue(bands, 100, 101)).toBeCloseTo(1);
    expect(columnValue(bands, 25, 101)).toBeCloseTo(columnValue(bands, 75, 101));
  });

  test("rises at once and falls slowly", () => {
    expect(settle(0, 1)).toBeGreaterThan(0.5);
    expect(settle(1, 0)).toBeGreaterThan(0.8);
  });

  test("reads the identity's colors as the browser gives them", () => {
    expect(rgbOf("#9cfa05")).toEqual([156, 250, 5]);
    expect(rgbOf(" #fff ")).toEqual([255, 255, 255]);
    expect(rgbOf("rgb(63, 102, 0)")).toEqual([63, 102, 0]);
    expect(rgbOf("")).toBeNull();
  });

  test("WavePainter batches lit dots into quantized buckets and scales a downsampled glow canvas", () => {
    const painter = new WavePainter();
    let dotFills = 0;
    let dotRects = 0;
    let glowScale: [number, number] = [0, 0];
    let glowFills = 0;
    const makeCtx = (
      w: number,
      h: number,
      onFill: () => void,
      onRect?: () => void,
      onTransform?: (a: number, d: number) => void,
    ) =>
      ({
        canvas: { width: w, height: h },
        fillStyle: "",
        setTransform: (a: number, _b: number, _c: number, d: number) => onTransform?.(a, d),
        clearRect: () => {},
        beginPath: () => {},
        moveTo: () => {},
        arc: () => {},
        rect: () => onRect?.(),
        fill: () => onFill(),
      }) as unknown as CanvasRenderingContext2D;

    const dots = makeCtx(
      640,
      240,
      () => dotFills++,
      () => dotRects++,
    );
    const glow = makeCtx(
      160,
      60,
      () => glowFills++,
      undefined,
      (a, d) => {
        glowScale = [a, d];
      },
    );
    const me = new Float32Array(WAVE_BANDS).fill(0.8);
    const them = new Float32Array(WAVE_BANDS).fill(0.4);
    const look = {
      me: [156, 250, 5] as [number, number, number],
      them: [80, 180, 255] as [number, number, number],
      off: "rgba(255,255,255,0.1)",
      pitch: 10,
      still: false,
    };
    painter.paint(dots, glow, { width: 320, height: 120, ratio: 2 }, me, them, look, 1000);
    // Unlit background + quantized lit buckets (at most 64 buckets, far fewer than dotRects).
    expect(dotRects).toBeGreaterThan(100);
    expect(dotFills).toBeGreaterThan(1);
    expect(dotFills).toBeLessThanOrEqual(65);
    expect(glowFills).toBeGreaterThan(0);
    expect(glowScale).toEqual([0.5, 0.5]);
  });
});
