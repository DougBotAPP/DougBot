import { describe, expect, test } from "bun:test";
import { launchOrbFrame, switchOrbFrame } from "../src/features/launch/curtain";
import {
  CONSTELLATION_LENS_FILTER_SHADER,
  clamp01W,
  DICTATION_BRIDGE_SHADER,
  HOLD_LIQUID_SHADER,
  ISLAND_BEVEL_SHADER,
  ISLAND_OUTER_SHADER,
  PULL_DROP_SHADER,
  SEND_SHOCKWAVE_SHADER,
  shockwaveEnvelope,
  sminPoly,
  smoothstepW,
  stageRadialStops,
  VIDRO_ORB_REFRACT_SHADER,
  VIDRO_ORB_SHADER,
  VOICE_METABALL_SHADER,
  vidroLaunchCurve,
  warningShiftRgb,
} from "../src/ui/motion/vidro-lima";

describe("vidro-lima worklet curves & color shifts", () => {
  test("clamp01W and smoothstepW guard NaN, Infinity, and out-of-range inputs", () => {
    expect(clamp01W(-1)).toBe(0);
    expect(clamp01W(0.42)).toBe(0.42);
    expect(clamp01W(2)).toBe(1);
    expect(clamp01W(Number.NaN)).toBe(0);
    expect(clamp01W(Number.POSITIVE_INFINITY)).toBe(0);

    expect(smoothstepW(0.58, 0.74, 0.4)).toBe(0);
    expect(smoothstepW(0.58, 0.74, 0.66)).toBeCloseTo(0.5, 5);
    expect(smoothstepW(0.58, 0.74, 0.9)).toBe(1);
    expect(smoothstepW(0.5, 0.5, 0.5)).toBe(1);
    expect(smoothstepW(0, 1, Number.NaN)).toBe(0);
  });

  test("sminPoly smoothly blends two SDF distances below the hard min", () => {
    expect(sminPoly(10, 50, 18)).toBeLessThanOrEqual(10);
    const join = sminPoly(4, 4, 20);
    // At equal distances a == b, polynomial smin dips smoothly by k * 0.25 = 5
    expect(join).toBeCloseTo(4 - 5, 5);
    expect(Number.isFinite(sminPoly(Number.NaN, 10, 0))).toBe(true);
  });

  test("vidroLaunchCurve contracts monotonically on one C-infinity curve and morphs orb -> squircle around 63%", () => {
    const startR = 520;
    const endR = 16;
    const f0 = vidroLaunchCurve(0, startR, endR);
    expect(f0.radius).toBeCloseTo(startR, 4);
    expect(f0.cornerRatio).toBe(0.5);
    expect(f0.squircleMorph).toBe(0);

    let prevR = f0.radius;
    for (let i = 1; i <= 20; i++) {
      const p = i / 20;
      const f = vidroLaunchCurve(p, startR, endR);
      expect(f.radius).toBeLessThanOrEqual(prevR + 1e-9);
      prevR = f.radius;
    }

    // Holds pure circular orb through p = 0.58, morphs through ~63%, settles on 0.28 official squircle by 0.74.
    expect(vidroLaunchCurve(0.58, startR, endR).cornerRatio).toBe(0.5);
    const midMorph = vidroLaunchCurve(0.635, startR, endR);
    expect(midMorph.cornerRatio).toBeGreaterThan(0.28);
    expect(midMorph.cornerRatio).toBeLessThan(0.5);
    const settled = vidroLaunchCurve(0.75, startR, endR);
    expect(settled.cornerRatio).toBeCloseTo(0.28, 5);
    expect(settled.peekMix).toBe(1);

    const end = vidroLaunchCurve(1, startR, endR);
    expect(end.radius).toBeCloseTo(endR, 5);
  });

  test("warningShiftRgb transitions through warm amber at midpoint without muddy olive drop", () => {
    for (const dark of [true, false]) {
      const start = warningShiftRgb(0, dark);
      const mid = warningShiftRgb(0.5, dark);
      const end = warningShiftRgb(1, dark);

      // Start is pure Vidro Lima (G dominant, high B-low).
      expect(start[1]).toBeGreaterThan(0.95);
      // Midpoint is warm amber (#FACC15): high R (>0.95), high G (~0.80), low B (<0.12).
      expect(mid[0]).toBeGreaterThan(0.95);
      expect(mid[1]).toBeGreaterThan(0.75);
      expect(mid[2]).toBeLessThan(0.12);
      // End is coral red (R clearly above G).
      expect(end[0]).toBeGreaterThan(0.9);
      expect(end[0]).toBeGreaterThan(end[1] + 0.4);
    }
  });

  test("shockwaveEnvelope starts and ends invisible and expands smoothly", () => {
    expect(shockwaveEnvelope(0).opacity).toBe(0);
    expect(shockwaveEnvelope(1).opacity).toBe(0);
    const early = shockwaveEnvelope(0.2);
    const late = shockwaveEnvelope(0.6);
    expect(early.opacity).toBeGreaterThan(0.5);
    expect(late.scale).toBeGreaterThan(early.scale);
    expect(late.width).toBeLessThan(early.width);
  });

  test("stageRadialStops decreases monotonically and terminates at exact zero alpha", () => {
    const stops = stageRadialStops([156 / 255, 250 / 255, 5 / 255, 0.17]);
    expect(stops).toHaveLength(9);
    expect(stops[0]?.offset).toBe(0);
    expect(stops[0]?.opacity).toBeCloseTo(0.17, 4);
    expect(stops[8]?.offset).toBe(1);
    expect(stops[8]?.opacity).toBe(0);
    expect(stops[8]?.css).toMatch(/, 0\)$/);
    for (let i = 1; i < stops.length; i++) {
      const curr = stops[i];
      const prev = stops[i - 1];
      if (!curr || !prev) continue;
      expect(curr.offset).toBeGreaterThan(prev.offset);
      expect(curr.opacity).toBeLessThanOrEqual(prev.opacity);
    }
  });

  test("all SkSL shader sources expose half4 main(float2 p) without WebGL headers", () => {
    for (const src of [
      VIDRO_ORB_SHADER,
      VIDRO_ORB_REFRACT_SHADER,
      CONSTELLATION_LENS_FILTER_SHADER,
      VOICE_METABALL_SHADER,
      HOLD_LIQUID_SHADER,
      DICTATION_BRIDGE_SHADER,
      ISLAND_BEVEL_SHADER,
      ISLAND_OUTER_SHADER,
      PULL_DROP_SHADER,
      SEND_SHOCKWAVE_SHADER,
    ]) {
      expect(src).toContain("half4 main(float2 p)");
      expect(src).not.toContain("#version");
      expect(src).not.toContain("vec3(");
      expect(src).not.toContain("vec2(");
    }
  });

  test("VIDRO_ORB_SHADER tapers outer halo and shadow to zero before the square canvas edge", () => {
    expect(VIDRO_ORB_SHADER).toContain("canvasEdge");
    expect(VIDRO_ORB_SHADER).toContain("haloTaper");
    expect(VIDRO_ORB_SHADER).toContain("smoothstep(safeR + haloSpan");
  });

  test("launchOrbFrame opens into translucent crystal orb mid-contraction, seals back, and guards NaN", () => {
    const start = launchOrbFrame(0, 390, 844, 32, 74, 32);
    const mid = launchOrbFrame(0.45, 390, 844, 32, 74, 32);
    const end = launchOrbFrame(0.95, 390, 844, 32, 74, 32);

    expect(start.glassBody).toBeGreaterThan(0.9);
    expect(mid.glassBody).toBeLessThan(0.65);
    expect(mid.squash).toBeGreaterThan(0);
    expect(end.glassBody).toBeGreaterThan(0.9);

    const safe = launchOrbFrame(Number.NaN, Number.NaN, 844, 32, Number.NaN, 32);
    expect(Number.isFinite(safe.cx)).toBe(true);
    expect(Number.isFinite(safe.cy)).toBe(true);
    expect(Number.isFinite(safe.radius)).toBe(true);
    expect(Number.isFinite(safe.glassBody)).toBe(true);
  });

  test("switchOrbFrame swells into translucent orb then condenses cleanly onto dock badge", () => {
    const mid = switchOrbFrame(0.45, 390, 844, 32, 76, 32);
    const docked = switchOrbFrame(0.92, 390, 844, 32, 76, 32);

    expect(mid.radius).toBeGreaterThan(80);
    expect(mid.cornerRatio).toBe(0.5);
    expect(mid.glassBody).toBeLessThan(0.65);

    expect(docked.radius).toBeLessThan(26);
    expect(docked.cornerRatio).toBeCloseTo(0.28, 2);

    const safe = switchOrbFrame(Number.NaN, Number.NaN, 844, Number.NaN, 76, 32);
    expect(Number.isFinite(safe.cx)).toBe(true);
    expect(Number.isFinite(safe.cy)).toBe(true);
    expect(Number.isFinite(safe.radius)).toBe(true);
    expect(Number.isFinite(safe.cornerRatio)).toBe(true);
  });
});
