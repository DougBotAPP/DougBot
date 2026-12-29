import { expect, test } from "bun:test";
import { loudness } from "@/components/artifacts/sound-peaks";

test("a sound's wave: its average loudness in steps, the loudest at 1, silence flat", () => {
  const quiet = Array.from({ length: 100 }, (_, i) => (i % 2 ? 0.1 : -0.1));
  const loud = quiet.map((v) => v * 4);
  expect(loudness([Float32Array.from([...quiet, ...loud])], 2).map((v) => Math.round(v * 100))).toEqual([25, 100]);
  // Both channels count, and a sound shorter than the wave has one step per sample.
  expect(loudness([new Float32Array(3), new Float32Array(3).fill(1)], 400)).toEqual([1, 1, 1]);
  expect(loudness([new Float32Array(8)], 4)).toEqual([0, 0, 0, 0]);
  expect(loudness([], 4)).toEqual([]);
});
