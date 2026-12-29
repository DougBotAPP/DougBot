import { expect, test } from "bun:test";
import { resources } from "@dougbot/i18n";
import type { StudioBoard, StudioScene } from "@dougbot/ui/app-api";
import { storyboardFrames } from "@dougbot/ui/studio-frames";
import i18next from "i18next";
import { ApiError } from "../src/index";
import { errorText } from "../src/lib/errors";
import { sceneIndex } from "../src/lib/film-review";

test("c4817fed06 each studio refusal uses the selected language even with a raw server message", async () => {
  const groups = {
    studio: [
      "generation_failed",
      "generation_mismatch",
      "invalid_output",
      "invalid_shot",
      "quote_changed",
      "unknown_price",
    ],
    video_review: ["approved_scene", "bad_area", "bad_film", "bad_scenes", "duplicate_part", "stale_scenes"],
  };
  for (const lng of Object.keys(resources)) {
    const client = i18next.createInstance();
    await client.init({ lng, resources, fallbackLng: false, initAsync: false });
    for (const [prefix, names] of Object.entries(groups))
      for (const name of names) {
        const code = `${prefix}.${name}`;
        const key = `errors.review.${name.replace(/_(.)/g, (_, c) => c.toUpperCase())}`;
        const words = client.getResource(lng, "translation", key);
        expect(typeof words).toBe("string");
        if (lng !== "en") expect(words).not.toBe(client.getResource("en", "translation", key));
        for (const status of [400, 409, 500])
          expect(errorText(client.t, new ApiError(status, code, "raw", { name: "untrusted" }), lng)).toBe(words);
      }
  }
});

const board = (scenes: StudioScene[]): StudioBoard => ({ scenes, title: "", bible: "v1", summary: "" });
const shot = (prompt: string, camera: string): StudioScene => ({
  prompt,
  camera,
  label: "",
  narration: "",
  seconds: 3,
});

test("each prompt and camera pair consumes its own frames in order, even after edits and reordering", () => {
  const shots = [shot("a:", "b"), shot("a", ":b"), shot("", "a:b"), shot("猫", ""), shot("a", "b")];
  for (let n = 0; n < 64; n++) {
    const old = board(Array.from({ length: n }, (_, i) => shots[(i * 3 + n) % shots.length] as StudioScene));
    const frames = old.scenes.slice(1).map((_, i) => (i % 4 ? String(i) : null));
    const project = { board: old, frames };
    expect(storyboardFrames(project, old)).toBe(frames);
    expect(storyboardFrames({ board: old }, old)).toBeUndefined();
    for (const step of [1, 2, 5, 7]) {
      const next = board(
        Array.from({ length: n + 3 }, (_, i) => ({
          ...(shots[((n + i) * step) % shots.length] as StudioScene),
          label: String(i),
        })),
      );
      const available = old.scenes.map((s, i) => ({ ...s, frame: frames[i] ?? null }));
      const expected = next.scenes.map((s) => {
        const i = available.findIndex((t) => t.prompt === s.prompt && t.camera === s.camera);
        return i < 0 ? null : (available.splice(i, 1)[0]?.frame ?? null);
      });
      expect(storyboardFrames(project, next)).toEqual(expected);
      expect(storyboardFrames(project, { ...next, bible: "v2" })).toEqual(next.scenes.map(() => null));
    }
  }
});

test("reversing a full board reads the original shots at most once each", () => {
  let reads = 0;
  const scenes = Array.from({ length: 200 }, (_, i) => shot(String(i), ""));
  const frames = scenes.map((s) => s.prompt);
  const old = board(
    scenes.map((s) => ({
      ...s,
      get prompt() {
        reads++;
        return s.prompt;
      },
    })),
  );
  expect(storyboardFrames({ board: old, frames }, board(scenes.toReversed()))).toEqual(frames.toReversed());
  expect(reads).toBeLessThanOrEqual(scenes.length);
});

test("playback chooses the incoming shot at cuts and clamps to the last shot in logarithmic reads", () => {
  for (const n of [0, 1, 2, 3, 7, 16, 63, 199, 200]) {
    let end = 0;
    let reads = 0;
    const scenes = Array.from({ length: n }, (_, i) => {
      const startMs = end;
      end += 1 + ((i * 137) % 1000);
      const limit = end;
      return {
        startMs,
        get endMs() {
          reads++;
          return limit;
        },
        label: "",
        approved: false,
      };
    });
    for (const at of [-Infinity, -1, 0, Infinity, NaN, ...scenes.flatMap(({ endMs: t }) => [t - 1, t, t + 1])]) {
      const index = scenes.findIndex((s) => at < s.endMs);
      reads = 0;
      expect(sceneIndex(scenes, at)).toBe(index < 0 ? n - 1 : index);
      expect(reads).toBeLessThanOrEqual(Math.ceil(Math.log2(n + 1)));
    }
  }
});
