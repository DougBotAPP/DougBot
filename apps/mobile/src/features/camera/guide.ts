import type { ArtifactRef } from "@dougbot/client";

/**
 * The camera with a guide (ADR 0100's neighbor in the conversation, addendum 2026-12-15): to take a photo or a video
 * again with the same framing, the earlier one shows faded over the camera's picture. The guide is a view over the
 * preview, never a layer of the capture: what is taken is only what the camera sees.
 */

/** A guide's look: a still picture (a photo, a video's first frame from the server) or a local video, paused. */
export type CaptureReference =
  | { kind: "image"; uri: string; headers?: Record<string, string>; cacheKey?: string }
  | { kind: "video"; uri: string };

export type CaptureMode = "photo" | "video";

/** How faded the guide is: the steps a tap goes through, the middle one first. */
export const GUIDE_OPACITIES = [0.25, 0.4, 0.6] as const;
export const GUIDE_START = 1;

/** The next step of the guide's fade, wrapping around. */
export const nextGuideOpacity = (index: number) => (index + 1) % GUIDE_OPACITIES.length;

/** "40%": a step's share, for its label. */
export const guidePercent = (index: number) =>
  `${Math.round((GUIDE_OPACITIES[index] ?? GUIDE_OPACITIES[GUIDE_START]) * 100)}%`;

/** The longest a video taken here runs (the same five minutes as a voice message). */
export const CAPTURE_VIDEO_MAX_S = 300;

/** "0:07", "1:02": the recording's clock. */
export function captureClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A file waiting in the field, as a guide: the last photo or video, newest first. */
export function lastPendingReference(files: readonly { uri: string; type: string }[]): CaptureReference | null {
  for (let i = files.length - 1; i >= 0; i--) {
    const f = files[i];
    if (!f) continue;
    if (f.type.startsWith("image/")) return { kind: "image", uri: f.uri };
    if (f.type.startsWith("video/")) return { kind: "video", uri: f.uri };
  }
  return null;
}

/** The mode a guide opens the camera in: a video's guide starts on video. */
export const modeFor = (reference: CaptureReference | null, kindOfRef?: "image" | "video"): CaptureMode =>
  reference?.kind === "video" || kindOfRef === "video" ? "video" : "photo";

const PICTURE_TITLE = /\.(jpe?g|png|heic|heif|webp|gif|avif)$/i;
const VIDEO_TITLE = /\.(mp4|mov|m4v|webm|3gp)$/i;

/**
 * The photo or video of a message a retake can follow: its first file that is one (by its size, which only pictures
 * carry, or by its name), and which of the two it is. Null when it has none.
 */
export function mediaRefOf(
  refs: readonly ArtifactRef[],
): { id: string; version?: number; kind: "image" | "video" } | null {
  for (const r of refs) {
    if (r.deleted) continue;
    const title = r.title ?? "";
    const kind = VIDEO_TITLE.test(title)
      ? "video"
      : PICTURE_TITLE.test(title) || (r.width && r.height)
        ? "image"
        : null;
    if (kind) return { id: r.id, ...(typeof r.version === "number" ? { version: r.version } : {}), kind };
  }
  return null;
}

/** What the camera hands back: a file for the field, named as the library's are. */
export function capturedFile(uri: string, mode: CaptureMode, at = Date.now()) {
  return mode === "video"
    ? { uri, name: `video-${at}.mp4`, type: uri.toLowerCase().endsWith(".mov") ? "video/quicktime" : "video/mp4" }
    : { uri, name: `photo-${at}.jpg`, type: "image/jpeg" };
}
