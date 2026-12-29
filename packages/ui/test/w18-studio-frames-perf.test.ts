import { describe, expect, test } from "bun:test";
import type { StudioBoard, StudioProject, StudioScene } from "../src/studio-api";
import { storyboardFrames } from "../src/studio-frames";

function scene(prompt: string, camera = "static", label = ""): StudioScene {
  return { label: label || prompt, prompt, camera, seconds: 5, narration: "" };
}

/** Naive O(N^2) reference matching the original `findIndex` + `used` Set contract. */
function referenceStoryboardFrames(
  project: Pick<StudioProject, "board" | "frames">,
  next: StudioBoard,
): (string | null)[] | undefined {
  const { frames, board } = project;
  if (!frames || !board) return;
  if (next === board) return frames;
  const used = new Set<number>();
  return next.scenes.map((s) => {
    if (board.bible !== next.bible) return null;
    const i = board.scenes.findIndex(
      (shot, index) => !used.has(index) && shot.prompt === s.prompt && shot.camera === s.camera,
    );
    if (i === -1) return null;
    used.add(i);
    return frames[i] ?? null;
  });
}

describe("storyboardFrames O(N) matching", () => {
  test("preserves reference identity, missing inputs, bible invalidation and duplicate FIFO consumption", () => {
    const board: StudioBoard = {
      title: "T",
      bible: "warm",
      summary: "",
      scenes: [
        scene("intro", "pan"),
        scene("dup", "static"),
        scene("dup", "static"),
        scene("dup", "pan"),
        scene("a\0b", "c"),
        scene("a", "b\0c"),
      ],
    };
    const frames = ["f0", "f1", null, "f3", "f4", "f5"];

    expect(storyboardFrames({ board, frames: undefined }, board)).toBeUndefined();
    expect(storyboardFrames({ board: undefined, frames }, board)).toBeUndefined();
    expect(storyboardFrames({ board, frames }, board)).toBe(frames);

    // Bible change clears every still.
    expect(storyboardFrames({ board, frames }, { ...board, bible: "cool" })).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
    ]);

    // Duplicate (prompt, camera) pairs consume stills in original FIFO order; null bytes never collide.
    const next: StudioBoard = {
      ...board,
      scenes: [
        scene("dup", "static"),
        scene("a", "b\0c"),
        scene("dup", "static"),
        scene("dup", "static"),
        scene("a\0b", "c"),
        scene("dup", "pan"),
        scene("intro", "pan"),
      ],
    };
    const got = storyboardFrames({ board, frames }, next);
    expect(got).toEqual(["f1", "f5", null, null, "f4", "f3", "f0"]);
    expect(got).toEqual(referenceStoryboardFrames({ board, frames }, next));
  });

  test("matches the reference implementation across randomized boards with heavy duplicates and moves", () => {
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const prompts = ["sun", "moon", "rain", "a\0b", "a", ""];
    const cameras = ["static", "pan", "b\0c", "c", ""];
    for (let trial = 0; trial < 40; trial++) {
      const lenA = Math.floor(rand() * 30);
      const lenB = Math.floor(rand() * 30);
      const makeScenes = (len: number) =>
        Array.from({ length: len }, () =>
          scene(prompts[Math.floor(rand() * prompts.length)] ?? "", cameras[Math.floor(rand() * cameras.length)] ?? ""),
        );
      const board: StudioBoard = { title: "A", bible: "b", summary: "", scenes: makeScenes(lenA) };
      const next: StudioBoard = {
        title: "B",
        bible: trial % 7 === 0 ? "other" : "b",
        summary: "",
        scenes: makeScenes(lenB),
      };
      const frames = Array.from({ length: Math.max(0, lenA - (trial % 3)) }, (_, i) => (i % 4 === 0 ? null : `f-${i}`));
      expect(storyboardFrames({ board, frames }, next)).toEqual(referenceStoryboardFrames({ board, frames }, next));
    }
  });

  test("maps 200 reversed scenes in linear time, dramatically faster than O(N^2)", () => {
    const n = 200;
    const scenes = Array.from({ length: n }, (_, i) =>
      scene(`A cinematic tracking shot of scene ${i} with warm lighting`, i % 3 === 0 ? "pan" : "static"),
    );
    const board: StudioBoard = { title: "Film", bible: "warm", summary: "", scenes };
    const frames = Array.from({ length: n }, (_, i) => `frame-${i}`);
    const next: StudioBoard = { ...board, scenes: [...scenes].reverse() };

    expect(storyboardFrames({ board, frames }, next)).toEqual(referenceStoryboardFrames({ board, frames }, next));

    const t0 = performance.now();
    for (let i = 0; i < 100; i++) storyboardFrames({ board, frames }, next);
    const elapsedMs = performance.now() - t0;
    // 100 calls at N=200 should complete in just a few milliseconds in O(N).
    expect(elapsedMs).toBeLessThan(200);
  });
});
