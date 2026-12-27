import { expect, test } from "bun:test";
import { chaptersForReview, checkedScenes, checkedUntil, scenesOf } from "../src/video-review-scenes";
import { TIMELINE_MAX_MS } from "../src/video-timeline";

test("chapter labels, boundaries and the implicit opening always fit a save, even at the marker limit", () => {
  const durationMs = 600_000;
  const markers = Array.from({ length: 200 }, (_, i) => ({
    atMs: (i + 1) * 1000,
    label: `${"x".repeat(119)}🎬`,
    kind: "chapter",
  }));
  const version = {
    timeline: { durationMs, markers },
    qa: { measured: { durationMs: 300_000 }, findings: [{ code: "partial_measure" }] },
    scenes: null,
  };
  const scenes = scenesOf(version);
  expect(scenes).toHaveLength(200);
  expect(scenes[0]).toEqual({ startMs: 0, endMs: 1000, label: "", approved: false });
  expect(scenes[1]?.label).toBe("x".repeat(119));
  expect(scenes.at(-1)?.endMs).toBe(durationMs);
  expect(checkedScenes(version, { previous: scenes, scenes, durationMs })).toEqual(scenes);
});

test("measured cuts group short shots, avoid tiny tails and keep the unmeasured part of long films", () => {
  for (const durationMs of [60_000, 91_500, 101_000, 305_000, 1_207_800, 9_000_000, TIMELINE_MAX_MS]) {
    const cutTimesMs = Array.from({ length: 600 }, (_, i) => i * 1000).reverse();
    const version = {
      scenes: null,
      timeline: null,
      qa: { measured: { durationMs: Math.min(durationMs, 600_000), fullDurationMs: durationMs, cutTimesMs } },
    };
    const scenes = scenesOf(version);
    expect(scenes.length).toBeGreaterThan(1);
    expect(scenes.length).toBeLessThanOrEqual(200);
    expect(scenes.every((s) => !s.approved && s.endMs - s.startMs >= 30_000)).toBe(true);
    if (durationMs <= 9_000_000) expect(scenes.every((s) => s.endMs - s.startMs <= 60_000)).toBe(true);
    expect(checkedScenes(version, { previous: scenes, scenes, durationMs })).toEqual(scenes);
  }
  const sparse = {
    scenes: null,
    timeline: null,
    qa: { measured: { durationMs: 100_000, cutTimesMs: [34_000, 66_000] } },
  };
  expect(scenesOf(sparse).map((scene) => scene.startMs)).toEqual([0, 34_000, 66_000]);
});

test("a duration alone leaves the split to the player, with only the initial frame difference allowed", () => {
  const version = { scenes: null, timeline: null, qa: { measured: { durationMs: 120_000, cuts: 75 } } };
  expect(scenesOf(version)).toEqual([]);
  const durationMs = 120_035;
  const scenes = [{ startMs: 0, endMs: durationMs, label: "", approved: false }];
  expect(checkedScenes(version, { previous: [], scenes, durationMs })).toEqual(scenes);
  expect(() =>
    checkedScenes(
      { ...version, scenes },
      {
        previous: scenes,
        durationMs: 120_000,
        scenes: [{ startMs: 0, endMs: 120_000, label: "", approved: false }],
      },
    ),
  ).toThrow("Duration differs");
});

test("a chapter list fits a measured original to the frame, never accepts approvals or loses the unmeasured tail", () => {
  const qa = { measured: { durationMs: 600000, fullDurationMs: 7200000, cutTimesMs: [45000] } };
  expect(checkedUntil(qa)).toBe(600000);
  expect(checkedUntil({ measured: { durationMs: 600000 } })).toBeUndefined();
  const first = { label: "Arrival", endMs: 12000 };
  const last = { label: "Journey", endMs: 7199999 };
  expect(chaptersForReview([first, last], qa, null)).toEqual([
    { ...first, startMs: 0, approved: false },
    { ...last, startMs: 12000, endMs: 7200000, approved: false },
  ]);
  for (const input of [
    [first],
    [first, first, last],
    [{ ...first, approved: true }, last],
    [{ ...first, label: " " }, last],
  ])
    expect(() => chaptersForReview(input, qa, null)).toThrow();
});
