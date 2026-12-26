import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureClock,
  capturedFile,
  GUIDE_OPACITIES,
  guidePercent,
  lastPendingReference,
  mediaRefOf,
  modeFor,
  nextGuideOpacity,
} from "../src/features/camera/guide";

describe("the camera's guide", () => {
  test("the fade goes through its steps and wraps", () => {
    expect(GUIDE_OPACITIES.map((_, i) => guidePercent(i))).toEqual(["25%", "40%", "60%"]);
    expect(nextGuideOpacity(0)).toBe(1);
    expect(nextGuideOpacity(GUIDE_OPACITIES.length - 1)).toBe(0);
  });

  test("the last photo or video waiting in the field is the guide", () => {
    const files = [
      { uri: "a.jpg", type: "image/jpeg" },
      { uri: "b.mp4", type: "video/mp4" },
      { uri: "c.pdf", type: "application/pdf" },
    ];
    expect(lastPendingReference(files)).toEqual({ kind: "video", uri: "b.mp4" });
    expect(lastPendingReference(files.slice(0, 1))).toEqual({ kind: "image", uri: "a.jpg" });
    expect(lastPendingReference([{ uri: "c.pdf", type: "application/pdf" }])).toBeNull();
  });

  test("a video's guide opens on video", () => {
    expect(modeFor({ kind: "video", uri: "b.mp4" })).toBe("video");
    expect(modeFor({ kind: "image", uri: "poster" }, "video")).toBe("video");
    expect(modeFor(null)).toBe("photo");
  });

  test("a message's photo or video, by size or name; never a removed file or a document", () => {
    expect(
      mediaRefOf([
        { id: "d", title: "nota.pdf", version: 1 },
        { id: "p", version: 2, width: 10, height: 10 },
      ]),
    ).toEqual({
      id: "p",
      version: 2,
      kind: "image",
    });
    expect(mediaRefOf([{ id: "v", title: "take.MOV", version: 1 }])).toEqual({ id: "v", version: 1, kind: "video" });
    expect(mediaRefOf([{ id: "x", title: "a.jpg", deleted: true }])).toBeNull();
  });

  test("the clock and the file handed to the field", () => {
    expect(captureClock(7)).toBe("0:07");
    expect(captureClock(62.9)).toBe("1:02");
    expect(capturedFile("file:///x.mov", "video", 5)).toEqual({
      uri: "file:///x.mov",
      name: "video-5.mp4",
      type: "video/quicktime",
    });
    expect(capturedFile("file:///x.jpg", "photo", 5)).toEqual({
      uri: "file:///x.jpg",
      name: "photo-5.jpg",
      type: "image/jpeg",
    });
  });

  test("GuidedCamera commits mute before recordAsync and discards cancelled captures", () => {
    const src = readFileSync(join(import.meta.dir, "../src/features/camera/GuidedCamera.tsx"), "utf8");
    // Android CameraViewModule checks the native `mute` prop before starting recordAsync.
    expect(src).toContain("setPendingRecord({ mute: nextMute })");
    expect(src).toContain("if (!pendingRecord || mute !== pendingRecord.mute) return;");
    // Closing while recording or shooting must not attach the cancelled file.
    expect(src).toContain('if (video?.uri && !discarding.current) done(video.uri, "video");');
    expect(src).toContain('if (photo?.uri && !discarding.current) done(photo.uri, "photo");');
    expect(src).toContain("if (discarding.current) return;");
  });
});
