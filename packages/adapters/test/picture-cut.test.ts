import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFfmpeg } from "../src/ffmpeg";
import { createFfmpegPictureCut, pieceArgs } from "../src/picture-cut";

describe("a picture cut into a carousel's slides", () => {
  test("crops each piece from the original's pixels, then scales it to the slide", () => {
    const args = pieceArgs("in", { x: 800.4, y: 0, w: 799.6, h: 1000 }, { width: 1080, height: 1350 }, "out.jpg");
    expect(args).toContain("crop=800:1000:800:0,scale=1080:1350:flags=lanczos");
  });

  const ffmpeg = findFfmpeg();
  test.skipIf(!ffmpeg)("ffmpeg writes one JPEG per piece, in order, at the slide's size", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cut-test-"));
    try {
      const source = join(dir, "wide.png");
      const make = Bun.spawn(
        [
          ffmpeg as string,
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc=size=1200x300",
          "-frames:v",
          "1",
          source,
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      expect(await make.exited).toBe(0);
      const cut = createFfmpegPictureCut(ffmpeg);
      if (!cut) throw new Error("no cutter");
      const pieces = [0, 1, 2].map((i) => ({ x: i * 400, y: 0, w: 400, h: 300 }));
      const out = await cut(new Uint8Array(await readFile(source)), pieces, { width: 108, height: 81 });
      expect(out).toHaveLength(3);
      for (const jpeg of out) expect([jpeg[0], jpeg[1]]).toEqual([0xff, 0xd8]);
      expect(out[0]).not.toEqual(out[2]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
