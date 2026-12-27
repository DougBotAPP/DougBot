import { expect, test } from "bun:test";
import { filmSlots, inScene, joinScene, sceneIndex, splitScene, timedScenes } from "../src/lib/film-review";
import type { VideoReview, VideoReviewNote } from "../src/video-reviews/types";

test("long chapters cover six hours including the last frame, with bounded navigation", () => {
  for (const ms of [1, 89999, 90000, 93001, 120501, 21600000]) {
    const scenes = timedScenes(ms);
    expect(scenes.length).toBeLessThanOrEqual(200);
    expect(scenes.at(-1)?.endMs).toBe(ms);
    expect(sceneIndex(scenes, ms)).toBe(scenes.length - 1);
    expect(scenes.every((s, i) => s.startMs === (scenes[i - 1]?.endMs ?? 0) && s.endMs > s.startMs)).toBe(true);
  }
  expect(timedScenes(Number.POSITIVE_INFINITY)).toEqual([]);
  expect(timedScenes(89999)).toHaveLength(1);
  const max = timedScenes(21600000);
  expect(max).toHaveLength(200);
  expect(splitScene(max, 500)).toBe(max);
});

test("only ranges that actually cross a cut appear twice", () => {
  const scenes = timedScenes(120000);
  const matches = (atMs: number | null, endMs: number | null = null) =>
    scenes.map((s, i) => inScene({ atMs, endMs } as VideoReviewNote, s, i === 1));
  expect(matches(60000)).toEqual([false, true]);
  expect(matches(59999, 60001)).toEqual([true, true]);
  expect(matches(59999, 60000)).toEqual([true, false]);
  expect(matches(120000)).toEqual([false, true]);
  expect(matches(null)).toEqual([false, false]);
  expect(sceneIndex(scenes, 60000)).toBe(1);
});

test("splitting or joining reopens only affected approvals and keeps the original title", () => {
  const scenes = timedScenes(180000).map((s, i) => ({ ...s, approved: true, label: String(i) }));
  const split = splitScene(scenes, 70000);
  expect(split.map((s) => [s.startMs, s.approved, s.label])).toEqual([
    [0, true, "0"],
    [60000, false, "1"],
    [70000, false, ""],
    [120000, true, "2"],
  ]);
  expect(joinScene(split, 2)).toEqual(scenes.map((s, i) => ({ ...s, approved: i !== 1 })));
  for (const at of [0, 60000, 180000, NaN]) expect(splitScene(scenes, at)).toBe(scenes);
  expect(joinScene(scenes, 0)).toBe(scenes);
});

test("the film waits for missing parts and ignores unrelated agents, channels, designs and archived versions", () => {
  const item = (id: string, part: number, over: Partial<VideoReview> = {}) =>
    ({
      id,
      film: { title: "One", part, total: 5 },
      medium: "video",
      agent: { id: "a" },
      status: "in_review",
      channelId: "room",
      ...over,
    }) as VideoReview;
  const items = [
    item("3", 3),
    item("2", 2, { medium: "design" }),
    item("4", 4, { agent: null }),
    item("5", 5, { channelId: "other" }),
    item("6", 2, { status: "archived" }),
  ];
  const slots = filmSlots(item("1", 1, { filmParts: items }), []);
  expect(slots.map((s) => s.review?.id)).toEqual(["1", undefined, "3", undefined, undefined]);
  const task = (i: number) => item(String(i), i, { film: undefined, taskId: "t", taskPart: i });
  expect(filmSlots(task(3), [task(2), task(1), item("4", 4, { taskId: "t" })]).map((s) => s.review?.id)).toEqual([
    "1",
    "2",
    "3",
  ]);
});
