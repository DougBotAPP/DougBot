import { expect, test } from "bun:test";
import { voiceActivity, voiceContour } from "../src/pointer/voice-contour";

test("the microphone takes over the wave on the first sample during the reply hold", () => {
  const activity = voiceActivity();
  expect(activity(10, 0.4, 0.8, false)).toEqual({ speaking: true, level: 0.4, clear: false });
  expect(activity(45, 0, 0.07, false)).toEqual({ speaking: true, level: 0.07, clear: false });
  expect(activity(80, 0, 0.7, false)).toEqual({ speaking: false, level: 0.7, clear: false });
});

test("mute clears local history immediately while playback can still drive the wave", () => {
  const activity = voiceActivity();
  const ring = voiceContour();
  ring.push(0.65);
  expect(activity(40, 0, 1, true)).toEqual({ speaking: false, level: 0, clear: true });
  expect(ring.clear()).toBe(ring.initial);
  expect(ring.clear()).toBeUndefined();
  expect(activity(80, 0.55, 1, true)).toEqual({ speaking: true, level: 0.55, clear: false });
  expect(ring.push(0.55)).toEqual(voiceContour().push(0.55));
  expect(activity(370, 0, 1, true).speaking).toBe(false);
});

test("the voice outline follows recent samples and stops redrawing after silence", () => {
  const ring = voiceContour();
  expect(ring.push(Number.NaN)).toBeUndefined();
  expect(ring.push(-1)).toBeUndefined();
  const attack = ring.push(1);
  expect(attack).not.toEqual(ring.initial);
  expect(attack).toEqual(voiceContour().push(2));
  expect(ring.push(0)).not.toEqual(attack);
  for (let frame = 1; frame < 11; frame++) ring.push(0);
  expect(ring.push(0)).toEqual(ring.initial);
  expect(ring.push(0)).toBeUndefined();
});

test("the closed voice contour stays within the logo gutter at full volume", () => {
  const ring = voiceContour();
  for (let frame = 0; frame < 12; frame++) {
    const shape = ring.push(1) ?? "";
    expect(shape).toMatch(/^M[\d. Q-]+Z$/);
    const coords = shape.match(/-?\d+\.\d+/g)?.map(Number) ?? [];
    expect(coords).toHaveLength(98);
    const radii = coords.flatMap((value, index) => (index % 2 ? [Math.hypot(value, coords[index - 1] ?? 0)] : []));
    expect(Math.max(...radii)).toBeLessThan(49);
    expect(Math.min(...radii)).toBeGreaterThan(34);
  }
});
