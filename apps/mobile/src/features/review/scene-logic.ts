import type {
  ReviewScene,
  ReviewScenesInput,
  ReviewWords,
  VideoReview,
  VideoReviewNote,
  VideoReviewSummary,
  VideoReviewVersion,
} from "@dougbot/client";
import { filmSlots, inScene, timedScenes } from "@dougbot/client/lib/film-review";

type Version = Pick<VideoReviewVersion, "version" | "scenes">;

/** Missing parts still take their numbered place but have no destination. */
export function filmNavigation(review: VideoReview, recent: VideoReviewSummary[], w: ReviewWords) {
  const slots = filmSlots(review, recent);
  return {
    active: slots.findIndex((slot) => slot.review?.id === review.id),
    items: slots.map(({ part, review: r }) => ({
      label: review.film ? `${w.studio.part} ${part}` : w.editor.part(part),
      title: r?.title,
      id: r?.artifactId ? r.id : undefined,
      status: r?.artifactId ? r.status : undefined,
      count: r?.openNotes ?? 0,
    })),
  };
}

/** A light copy can end a few frames before the original. Keep the version's own cuts and end when available. */
export function playerScenes(shown: Version | undefined, durationMs: number) {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return [];
  return shown?.scenes?.length ? shown.scenes : timedScenes(durationMs);
}

export function notesByScene(scenes: ReviewScene[], notes: VideoReviewNote[]) {
  return scenes.map((scene, i) => notes.filter((note) => inScene(note, scene, i === scenes.length - 1)));
}

/** Over the server's limits the player still navigates and takes notes. A single scene has no partial decision. */
export function toggleScene(
  shown: Version | undefined,
  durationMs: number,
  scenes: ReviewScene[],
  index: number,
): ReviewScenesInput | undefined {
  if (scenes.length < 2 || !scenes[index]) return;
  return sceneUpdate(
    shown,
    durationMs,
    scenes.map((scene, i) => (i === index ? { ...scene, approved: !scene.approved } : scene)),
  );
}

export function nextPending(scenes: ReviewScene[], index: number) {
  for (let offset = 1; offset < scenes.length; offset++) {
    const i = (index + offset) % scenes.length;
    if (!scenes[i].approved) return i;
  }
  return -1;
}

export function previewTimes(scenes: ReviewScene[]) {
  return scenes.map(({ startMs, endMs }) => (startMs + Math.min(800, Math.floor((endMs - startMs) / 2))) / 1000);
}

export function sceneUpdate(
  shown: Version | undefined,
  durationMs: number,
  scenes: ReviewScene[],
): ReviewScenesInput | undefined {
  const end = scenes.at(-1)?.endMs;
  const maxMs = 6 * 60 * 60_000;
  if (!shown || scenes.length > 200 || !end || end > maxMs || !(durationMs > 0 && durationMs <= maxMs)) return;
  return { version: shown.version, previous: shown.scenes ?? [], durationMs: end, scenes };
}

export type FramePoint = { x: number; y: number; areaWidth?: number; areaHeight?: number };
/** Convert a drag in points to the same normalized frame as the desktop review. */
export function frameSelection(width: number, height: number, x: number, y: number, endX = x, endY = y): FramePoint {
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  const ax = clamp(x / width),
    ay = clamp(y / height),
    bx = clamp(endX / width),
    by = clamp(endY / height);
  const areaWidth = Math.abs(bx - ax),
    areaHeight = Math.abs(by - ay);
  if (areaWidth * width < 5 || areaHeight * height < 5) return { x: ax, y: ay };
  return { x: (ax + bx) / 2, y: (ay + by) / 2, areaWidth, areaHeight };
}
