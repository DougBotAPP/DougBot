import { describe, expect, test } from "bun:test";
import { createFfmpegVideoGlance, framesFor, GLANCE_FRAMES, GLANCE_FRAMES_MAX, reachedOf } from "../src/video-glance";

describe("a video's glance", () => {
  test("the length a pass reaches is the last progress line's", () => {
    expect(reachedOf("frame=  50 time=00:00:04.90 bitrate\rframe= 120 time=00:00:11.90 bitrate=N/A")).toBe(11.9);
    expect(reachedOf("Duration: N/A, start: 0.000000")).toBeNull();
  });

  test("a long recording gets more frames, never past the most", () => {
    expect(framesFor(null)).toBe(GLANCE_FRAMES);
    expect(framesFor(8)).toBe(GLANCE_FRAMES);
    expect(framesFor(31)).toBe(7);
    expect(framesFor(600)).toBe(GLANCE_FRAMES_MAX);
  });

  const ffmpeg = Bun.which("ffmpeg");
  // A browser's screen recording is written as it goes: its WebM says no length, as a piped one doesn't.
  test.skipIf(!ffmpeg)("a recording that says no length is still seen across its whole length", async () => {
    const made = Bun.spawnSync(
      [
        ffmpeg ?? "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=12:size=160x120:rate=10",
        "-c:v",
        "libvpx",
        "-f",
        "webm",
        "pipe:1",
      ],
      { stdout: "pipe" },
    );
    const glance = createFfmpegVideoGlance(ffmpeg);
    const seen = await glance?.(new Uint8Array(made.stdout));
    expect(seen?.seconds).toBeGreaterThan(11);
    expect(seen?.frames.length).toBe(GLANCE_FRAMES);
  });
});
