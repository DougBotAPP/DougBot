import { describe, expect, test } from "bun:test";
import { probeOf } from "../src/whatsapp-media";

describe("probeOf", () => {
  test("parses container, video, audio, dimensions and duration from normal ffmpeg stderr", () => {
    const stderr = [
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from '/tmp/clip.mp4':",
      "  Metadata:",
      "    major_brand     : isom",
      "  Duration: 00:01:02.50, start: 0.000000, bitrate: 1500 kb/s",
      "  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1920x1080 [SAR 1:1 DAR 16:9], 30 fps",
      "  Stream #0:1[0x2](eng): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s",
    ].join("\n");
    expect(probeOf(stderr)).toEqual({
      container: "mov,mp4,m4a,3gp,3g2,mj2",
      video: "h264",
      audio: "aac",
      seconds: 62.5,
      width: 1920,
      height: 1080,
    });
  });

  test("parses stream lines without extra metadata between stream index and colon", () => {
    const stderr = [
      "Input #0, matroska,webm, from 'x.webm':",
      "  Stream #0:0: Video: vp9, 1280x720",
      "  Stream #0:1: Audio: opus",
    ].join("\n");
    expect(probeOf(stderr)).toEqual({
      container: "matroska,webm",
      video: "vp9",
      audio: "opus",
      seconds: null,
      width: 1280,
      height: 720,
    });
  });

  test("stays linear and still detects real container after crafted whitespace/digit metadata lines", () => {
    const craftedBeforeReal = [
      `    comment         : Input #0,${" ".repeat(20_000)}!`,
      `    title           : Stream #0:${"0".repeat(20_000)}`,
      `    tags            : Input #0, a${",b".repeat(5_000)}!`,
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from '/tmp/clip.mp4':",
      "  Duration: 00:00:15.00, start: 0.000000",
      "  Stream #0:0[0x1](und): Video: h264 (Main), yuv420p, 1280x720, 30 fps",
      "  Stream #0:1[0x2](eng): Audio: aac, 48000 Hz",
    ].join("\n");

    const started = performance.now();
    const probe = probeOf(craftedBeforeReal);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(50);
    expect(probe).toEqual({
      container: "mov,mp4,m4a,3gp,3g2,mj2",
      video: "h264",
      audio: "aac",
      seconds: 15,
      width: 1280,
      height: 720,
    });
  });

  test("returns nulls cleanly in linear time when only crafted non-matching tags exist", () => {
    const crafted = [
      `Input #0,${" ".repeat(20_000)}!`,
      `Stream #0:${"0".repeat(20_000)}`,
      `Stream #0:${"9".repeat(20_000)} no colon`,
    ].join("\n");

    const started = performance.now();
    const probe = probeOf(crafted);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(50);
    expect(probe).toEqual({
      container: null,
      video: null,
      audio: null,
      seconds: null,
      width: null,
      height: null,
    });
  });
});
