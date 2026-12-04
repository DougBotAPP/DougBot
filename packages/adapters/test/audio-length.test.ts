import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audioLengthOf, containerDurationOf, createFfmpegAudioLength, sizeBoundSeconds } from "../src/audio-length";

// A recording's length as the wallet relay charges it (docs/adr/doug-0135-doug-wallet.md §8.6): measured from the
// bytes, never what the sender says.

describe("audioLengthOf", () => {
  test("the samples decoded, or the container's duration when it says more", () => {
    // 7.29 s of 16 kHz mono 16-bit samples.
    expect(audioLengthOf(7.29 * 32_000, 600)).toEqual({ seconds: 600, by: "decoded" });
    expect(audioLengthOf(7.29 * 32_000, 2)).toEqual({ seconds: 7.29, by: "decoded" });
  });
  test("the container's duration when nothing decoded; null when neither is there", () => {
    expect(containerDurationOf("Duration: 00:01:02.50, start: 0")).toBe(62.5);
    expect(audioLengthOf(0, containerDurationOf("Duration: 00:01:02.50, start: 0"))).toEqual({
      seconds: 62.5,
      by: "container",
    });
    expect(audioLengthOf(0, containerDurationOf("Invalid data found"))).toBeNull();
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

  /** A file made with this machine's ffmpeg; null (the test says so) when its encoder can't make it here. */
  async function made(dir: string, name: string, args: string[]): Promise<Uint8Array | null> {
    const path = join(dir, name);
    const run = Bun.spawnSync([ffmpeg as string, "-hide_banner", "-loglevel", "error", "-y", ...args, path]);
    if (run.exitCode !== 0) {
      console.warn(`skipped: this ffmpeg can't make ${name} (${run.stderr.toString().trim().slice(0, 200)})`);
      return null;
    }
    return new Uint8Array(await readFile(path));
  }

  test.skipIf(!ffmpeg)("timestamps the sender squeezed never shrink the length: the samples are counted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "audio-length-test-"));
    try {
      // The review's file: 120 s of sound whose timestamps say about 4 s.
      const slow = await made(dir, "slow.webm", [
        "-f",
        "lavfi",
        "-i",
        "sine=d=120:r=16000",
        "-af",
        "asetpts=N/SR/30/TB",
        "-c:a",
        "libopus",
        "-b:a",
        "16k",
      ]);
      if (!slow) return;
      const { seconds, by } = await createFfmpegAudioLength()(slow);
      expect(by).toBe("decoded");
      expect(seconds).toBeGreaterThan(119);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!ffmpeg)("a playlist is never read: nothing it names is measured", async () => {
    const dir = await mkdtemp(join(tmpdir(), "audio-length-test-"));
    try {
      const long = await made(dir, "long.wav", ["-f", "lavfi", "-i", "sine=d=30:r=16000"]);
      if (!long) return;
      const list = new TextEncoder().encode(`ffconcat version 1.0\nfile '${join(dir, "long.wav")}'\n`);
      const measured = await createFfmpegAudioLength()(list);
      expect(measured.by).toBe("size");
      expect(measured.seconds).toBe(sizeBoundSeconds(list.byteLength));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!ffmpeg)("a decoding cut short by its deadline is billed at least the size bound", async () => {
    const dir = await mkdtemp(join(tmpdir(), "audio-length-test-"));
    try {
      const wav = await made(dir, "t.wav", ["-f", "lavfi", "-i", "sine=d=5:r=16000"]);
      if (!wav) return;
      const measured = await createFfmpegAudioLength(ffmpeg, { deadlineMs: 1 })(wav);
      expect(measured.seconds).toBeGreaterThanOrEqual(sizeBoundSeconds(wav.byteLength) - 0.001);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
