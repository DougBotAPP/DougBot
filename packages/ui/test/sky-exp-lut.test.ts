import { describe, expect, test } from "bun:test";
import { calmAt, expNeg, SKY_FRAME_MS } from "../src/sky/math";

describe("sky expNeg LUT and calmAt fast paths", () => {
  test("expNeg stays within <0.5 LSB (< 0.5/255) of Math.exp(-x) across [0, 20]", () => {
    const halfLsb = 0.5 / 255;
    let maxErr = 0;
    for (let i = 0; i <= 20_000; i++) {
      const x = i / 1000;
      const err = Math.abs(expNeg(x) - Math.exp(-x));
      if (err > maxErr) maxErr = err;
    }
    expect(maxErr).toBeLessThan(halfLsb);
    expect(maxErr).toBeLessThan(1e-4);
  });

  test("expNeg handles boundary and special inputs", () => {
    expect(expNeg(0)).toBe(1);
    expect(expNeg(-0.5)).toBeCloseTo(Math.exp(0.5), 10);
    expect(expNeg(10)).toBe(0);
    expect(expNeg(100)).toBe(0);
    expect(expNeg(Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("SKY_FRAME_MS targets ~15fps", () => {
    expect(SKY_FRAME_MS).toBeGreaterThanOrEqual(60);
    expect(SKY_FRAME_MS).toBeLessThanOrEqual(70);
  });

  test("calmAt returns 1 inside a zone, 0 past pad, and smoothstep in between", () => {
    const zones: [number, number, number, number][] = [[10, 20, 30, 40]];
    expect(calmAt(zones, 10, 20, 30)).toBe(1);
    expect(calmAt(zones, 10, 10, 20)).toBe(1);
    expect(calmAt(zones, 10, 0, 20)).toBe(0);
    expect(calmAt(zones, 10, 40, 30)).toBe(0);
    // Halfway into pad (dx = 5, dy = 0): q = 0.5, smoothstep = 0.5
    expect(calmAt(zones, 10, 5, 30)).toBeCloseTo(0.5, 6);
    // Diagonal corner past circle radius (dx = 8, dy = 8 -> d = 11.31 > 10): 0
    expect(calmAt(zones, 10, 2, 12)).toBe(0);
  });
});
