import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AVATAR_GIF, AVATAR_GIF_MAX_BYTES, avatarGifArgs, createFfmpegAvatarGif } from "../src/avatar-gif";

// An agent's state as a light looping GIF (docs/adr/doug-0167-animated-agent-pictures.md).

test("the GIF's arguments: the middle square, its rate, one palette for the clip, a bounce played back", () => {
  const frames = avatarGifArgs("in", "out.gif", { loop: "frames" }).join(" ");
  expect(frames).toContain(`trim=0:${AVATAR_GIF.seconds}`);
  expect(frames).toContain(`scale=${AVATAR_GIF.side}:${AVATAR_GIF.side}`);
  expect(frames).toContain(`fps=${AVATAR_GIF.fps}`);
  expect(frames).toContain(`max_colors=${AVATAR_GIF.colors}`);
  expect(frames).not.toContain("reverse");
  const bounce = avatarGifArgs("in", "out.gif", { loop: "bounce" }).join(" ");
  expect(bounce).toContain(`trim=0:${AVATAR_GIF.bounceSeconds}`);
  expect(bounce).toContain("reverse");
  const sent = avatarGifArgs("in", "out.gif", { loop: "frames", seconds: 6, side: 96, colors: 32, fps: 8 }).join(" ");
  expect(sent).toContain("trim=0:6");
  expect(sent).toContain("scale=96:96");
  expect(sent).toContain("fps=8");
  expect(sent).toContain("max_colors=32");
});

const ffmpeg = Bun.which("ffmpeg");
test.skipIf(!ffmpeg)(
  "a busy clip comes out a looping GIF under the cap",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "avatar-gif-test-"));
    try {
      const clip = join(dir, "clip.mp4");
      // Noise changes every pixel every frame: the heaviest a clip gets.
      const made = Bun.spawn(
        [
          ffmpeg as string,
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "nullsrc=s=320x240:r=25,geq=random(1)*255:128:128",
          "-t",
          "4",
          "-pix_fmt",
          "yuv420p",
          clip,
        ],
        { stderr: "pipe" },
      );
      expect(await made.exited).toBe(0);
      const gif = await createFfmpegAvatarGif()?.(new Uint8Array(await Bun.file(clip).arrayBuffer()), {
        loop: "bounce",
      });
      expect(gif).toBeDefined();
      expect(String.fromCharCode(...(gif as Uint8Array).subarray(0, 6))).toBe("GIF89a");
      expect((gif as Uint8Array).byteLength).toBeLessThanOrEqual(AVATAR_GIF_MAX_BYTES);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
