import { describe, expect, test } from "bun:test";
import { type ReviewScene, reviewWords, type VideoReview, type VideoReviewNote } from "@dougbot/client";
import { sceneIndex } from "@dougbot/client/lib/film-review";
import {
  filmNavigation,
  frameSelection,
  nextPending,
  notesByScene,
  playerScenes,
  previewTimes,
  sceneUpdate,
  toggleScene,
} from "../../src/features/review/scene-logic";

const sixHours = 6 * 60 * 60_000;
const cuts: ReviewScene[] = [
  { startMs: 0, endMs: 41_000, label: "Abertura", approved: true },
  { startMs: 41_000, endMs: 120_000, label: "Entrevista", approved: false },
];
const shown = { version: 3, scenes: cuts };

describe("reviewing scenes on the phone", () => {
  test("the next pending shot wraps around, skipping approved shots and the current one", () => {
    const scenes = [...cuts, ...cuts];
    expect(nextPending(scenes, 1)).toBe(3);
    expect(nextPending(scenes, 3)).toBe(1);
    expect(nextPending(cuts, 0)).toBe(1);
    expect(nextPending(cuts, 1)).toBe(-1);
    expect(nextPending([], 0)).toBe(-1);
    expect(
      nextPending(
        cuts.map((s) => ({ ...s, approved: true })),
        1,
      ),
    ).toBe(-1);
  });

  test("thumbnails sample inside each cut, even a one millisecond shot", () => {
    expect(
      previewTimes([
        ...cuts,
        { ...cuts[0], startMs: 120000, endMs: 120500 },
        { ...cuts[0], startMs: 120500, endMs: 120501 },
      ]),
    ).toEqual([0.8, 41.8, 120.25, 120.5]);
  });

  test("joining the last two scenes preserves the old version and its exact comparison list", () => {
    const joined = [{ ...cuts[1], startMs: 0 }];
    expect(sceneUpdate(shown, 119980, joined)).toEqual({
      version: 3,
      previous: cuts,
      durationMs: 120000,
      scenes: joined,
    });
    expect(sceneUpdate(shown, 120000, [])).toBeUndefined();
    expect(sceneUpdate({ version: 4 }, 120000, cuts)?.previous).toEqual([]);
  });

  test("marks use the frame's relative coordinates, even after dragging backwards or off the edge", () => {
    expect(frameSelection(400, 200, 300, 150, 100, 50)).toEqual({ x: 0.5, y: 0.5, areaWidth: 0.5, areaHeight: 0.5 });
    expect(frameSelection(400, 200, 0, 0, 450, 250)).toEqual({ x: 0.5, y: 0.5, areaWidth: 1, areaHeight: 1 });
    expect(frameSelection(400, 200, 100, 150, 102, 151)).toEqual({ x: 0.25, y: 0.75 });
    expect(frameSelection(400, 200, -10, 250)).toEqual({ x: 0, y: 1 });
  });

  test("film navigation keeps unsubmitted parts in place and the chosen film independent of the recent list", () => {
    const film = { title: "Viagem", part: 3, total: 4 };
    const current = {
      id: "c",
      medium: "video",
      film,
      channelId: "channel",
      artifactId: "movie",
      status: "in_review",
      openNotes: 2,
    } as VideoReview;
    const first = { ...current, id: "a", film: { ...film, part: 1 }, status: "approved" as const };
    const missing = { ...current, id: "d", film: { ...film, part: 4 }, artifactId: null };
    const other = { ...current, id: "b", film: { ...film, part: 2 } };
    const parts = filmNavigation({ ...current, filmParts: [missing, first] }, [other], reviewWords("pt-BR"));
    expect(parts.active).toBe(2);
    expect(parts.items.map((p) => p.id)).toEqual(["a", undefined, "c", undefined]);
    expect(parts.items[0]?.status).toBe("approved");
    expect(parts.items[1]?.status).toBeUndefined();
    expect(parts.items[2]?.count).toBe(2);
  });

  test("approving and reopening only change one scene, with the displayed version and the server's exact end", () => {
    const scenes = playerScenes(shown, 119_960);
    expect(scenes).toBe(cuts);
    const change = toggleScene(shown, 119_960, scenes, 1);
    expect(change).toEqual({
      version: 3,
      durationMs: 120_000,
      previous: cuts,
      scenes: [cuts[0], { ...cuts[1], approved: true }],
    });
    expect(cuts[1]?.approved).toBe(false);
    if (!change) throw new Error("Missing scene update");
    const reopened = toggleScene(change, 120_040, change.scenes, 0);
    expect(reopened?.previous).toBe(change.scenes);
    expect(reopened?.scenes).toEqual([
      { ...cuts[0], approved: false },
      { ...cuts[1], approved: true },
    ]);
  });

  test("time-based sections never masquerade as the server's previous scenes", () => {
    for (const version of [{ version: 1 }, { version: 1, scenes: [] }]) {
      const scenes = playerScenes(version, sixHours);
      expect(scenes).toHaveLength(200);
      expect(sceneIndex(scenes, sixHours)).toBe(199);
      const change = toggleScene(version, sixHours, scenes, 199);
      expect(change?.previous).toEqual([]);
      expect(change?.durationMs).toBe(sixHours);
      expect(change?.scenes.filter((s) => s.approved)).toEqual([{ ...scenes[199], approved: true }]);
    }
  });

  test("unloaded, single, oversized or unavailable scenes have no partial approval", () => {
    const short = { version: 1 };
    for (const ms of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(playerScenes(shown, ms)).toEqual([]);
    expect(toggleScene(short, 45_000, playerScenes(short, 45_000), 0)).toBeUndefined();
    expect(toggleScene(shown, 120_000, cuts, 2)).toBeUndefined();
    expect(toggleScene(undefined, 120_000, cuts, 0)).toBeUndefined();
    expect(toggleScene(shown, sixHours + 1, cuts, 0)).toBeUndefined();
    const long = playerScenes(short, sixHours + 1);
    expect(long).toHaveLength(200);
    expect(toggleScene(short, sixHours, long, 0)).toBeUndefined();
    const many = Array.from({ length: 201 }, (_, i) => ({ startMs: i, endMs: i + 1, approved: false, label: "" }));
    expect(toggleScene({ ...short, scenes: many }, 201, many, 200)).toBeUndefined();
  });

  test("the player and the note counts agree at cuts, across stretches and on the last frame", () => {
    const note = (id: string, atMs: number | null, endMs: number | null = null) =>
      ({ id, version: 3, atMs, endMs }) as VideoReviewNote;
    const notes = [
      note("opening", 0, 41_000),
      note("across", 40_000, 42_000),
      note("cut", 41_000),
      note("last", 120_000),
      note("whole", null),
    ];
    expect(sceneIndex(cuts, 41_000)).toBe(1);
    expect(notesByScene(cuts, notes).map((group) => group.map((n) => n.id))).toEqual([
      ["opening", "across"],
      ["across", "cut", "last"],
    ]);
  });
});
