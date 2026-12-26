import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFfmpeg } from "../src/ffmpeg";
import { createFfmpegPictureCut, pieceArgs, piecesArgs } from "../src/picture-cut";

describe("a picture cut into a carousel's slides", () => {
  test("crops each piece from the original's pixels, then scales it to the slide", () => {
    const args = pieceArgs("in", { x: 800.4, y: 0, w: 799.6, h: 1000 }, { width: 1080, height: 1350 }, "out.jpg");
    expect(args).toContain("crop=800:1000:800:0,scale=1080:1350:flags=lanczos");
    // Single-piece keeps the direct -vf fast path.
    expect(
      piecesArgs("in", [{ x: 800.4, y: 0, w: 799.6, h: 1000 }], { width: 1080, height: 1350 }, ["out.jpg"]),
    ).toEqual(args);
    // Multi-piece builds one -filter_complex graph with split + per-slide map.
    const multi = piecesArgs(
      "in",
      [
        { x: 0, y: 0, w: 400, h: 300 },
        { x: 400, y: 0, w: 400, h: 300 },
      ],
      { width: 108, height: 81 },
      ["p0.jpg", "p1.jpg"],
    );
    expect(multi).toContain("-filter_complex");
    expect(multi).toContain(
      "[0:v]split=2[s0][s1];[s0]crop=400:300:0:0,scale=108:81:flags=lanczos[o0];[s1]crop=400:300:400:0,scale=108:81:flags=lanczos[o1]",
    );
    expect(multi).toContain("[o0]");
    expect(multi).toContain("[o1]");
  });

  const ffmpeg = findFfmpeg();
  test.skipIf(!ffmpeg)("ffmpeg writes one JPEG per piece, byte-identical to sequential pieceArgs spawns", async () => {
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
      const picture = new Uint8Array(await readFile(source));
      expect(await cut(picture, [], { width: 108, height: 81 })).toEqual([]);
      const pieces = [0, 1, 2].map((i) => ({ x: i * 400, y: 0, w: 400, h: 300 }));
      const size = { width: 108, height: 81 };
      const out = await cut(picture, pieces, size);
      expect(out).toHaveLength(3);
      for (const jpeg of out) expect([jpeg[0], jpeg[1]]).toEqual([0xff, 0xd8]);
      expect(out[0]).not.toEqual(out[2]);

      // Verify byte-identical output against sequential single-piece ffmpeg invocations.
      for (const [i, piece] of pieces.entries()) {
        const refFile = join(dir, `ref${i}.jpg`);
        const refProc = Bun.spawn([ffmpeg as string, ...pieceArgs(source, piece, size, refFile)], {
          stdout: "ignore",
          stderr: "ignore",
        });
        expect(await refProc.exited).toBe(0);
        const refBytes = new Uint8Array(await readFile(refFile));
        expect(Buffer.from(out[i] as Uint8Array).equals(Buffer.from(refBytes))).toBe(true);
      }

      // Single-piece path matches its own reference JPEG byte-for-byte too.
      const single = await cut(picture, [pieces[1] as (typeof pieces)[number]], size);
      expect(single).toHaveLength(1);
      expect(Buffer.from(single[0] as Uint8Array).equals(Buffer.from(out[1] as Uint8Array))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
