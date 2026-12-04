import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audioLengthOf, createFfmpegAudioLength, sizeBoundSeconds } from "../src/audio-length";

// A recording's length as the wallet relay charges it (docs/adr/doug-0135-doug-wallet.md §8.6): measured from the
// bytes, never what the sender says.

describe("audioLengthOf", () => {
  test("the last decoded time wins over the container's duration", () => {
    const out = "Duration: 00:10:00.00, start\nsize=0kB time=00:00:00.00\nsize=N/A time=00:00:07.29 bitrate=N/A";
    expect(audioLengthOf(out)).toEqual({ seconds: 7.29, by: "decoded" });
  });
  test("the container's duration when nothing decoded; null when neither is there", () => {
    expect(audioLengthOf("Duration: 00:01:02.50, start: 0")).toEqual({ seconds: 62.5, by: "container" });
    expect(audioLengthOf("Invalid data found")).toBeNull();
  });
  test("the size bound is at least a second and grows with the bytes", () => {
    expect(sizeBoundSeconds(10)).toBe(1);
    expect(sizeBoundSeconds(20_001)).toBe(11);
  });
});

describe("createFfmpegAudioLength", () => {
  test("bytes that aren't sound fall back to the size bound", async () => {
    const measure = createFfmpegAudioLength(null);
    expect(await measure(new Uint8Array(4000))).toEqual({ seconds: 2, by: "size" });
  });

  const ffmpeg = Bun.which("ffmpeg");
  test.skipIf(!ffmpeg)("decodes a real recording's length", async () => {
    const dir = await mkdtemp(join(tmpdir(), "audio-length-test-"));
    try {
      const path = join(dir, "t.ogg");
      const made = Bun.spawnSync([
        ffmpeg as string,
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=d=3.5",
        "-c:a",
        "libopus",
        path,
      ]);
      if (made.exitCode !== 0) return;
      const { seconds, by } = await createFfmpegAudioLength()(new Uint8Array(await readFile(path)));
      expect(by).toBe("decoded");
      expect(Math.abs(seconds - 3.5)).toBeLessThan(0.1);
      expect((await createFfmpegAudioLength()(new Uint8Array([1, 2, 3]))).by).toBe("size");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
