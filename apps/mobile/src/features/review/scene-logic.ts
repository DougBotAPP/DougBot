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
  const m = scenes.length;
  if (m === 0) return [];
  const groups: VideoReviewNote[][] = Array.from({ length: m }, () => []);
  if (notes.length === 0) return groups;

  let monotonic = true;
  for (let i = 1; i < m; i++) {
    const prev = scenes[i - 1];
    const curr = scenes[i];
    if (prev && curr && (curr.startMs < prev.startMs || curr.endMs < prev.endMs)) {
      monotonic = false;
      break;
    }
  }
  if (!monotonic) {
    return scenes.map((scene, i) => notes.filter((note) => inScene(note, scene, i === m - 1)));
  }

  const lastScene = scenes[m - 1] as ReviewScene;
  for (let n = 0; n < notes.length; n++) {
    const note = notes[n];
    if (!note || note.atMs === null || Number.isNaN(note.atMs)) continue;
    const at = note.atMs;
    const end = note.endMs;
    if (end !== null && Number.isNaN(end)) continue;

    // Smallest index L with scenes[L].endMs > at; if none and at === last.endMs, only the last scene qualifies.
    let lo = 0;
    let hi = m;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((scenes[mid] as ReviewScene).endMs <= at) lo = mid + 1;
      else hi = mid;
    }
    let left = lo;
    if (left === m) {
      if (at === lastScene.endMs) left = m - 1;
      else continue;
    }

    // Largest index R where end !== null ? scenes[R].startMs < end : scenes[R].startMs <= at.
    const leftStart = (scenes[left] as ReviewScene).startMs;
    let right: number;
    if (end !== null) {
      if (leftStart >= end) continue;
      if (left === m - 1 || (scenes[left + 1] as ReviewScene).startMs >= end) {
        right = left;
      } else {
        let rLo = left + 1;
        let rHi = m;
        while (rLo < rHi) {
          const mid = (rLo + rHi) >>> 1;
          if ((scenes[mid] as ReviewScene).startMs < end) rLo = mid + 1;
          else rHi = mid;
        }
        right = rLo - 1;
      }
    } else {
      if (leftStart > at) continue;
      if (left === m - 1 || (scenes[left + 1] as ReviewScene).startMs > at) {
        right = left;
      } else {
        let rLo = left + 1;
        let rHi = m;
        while (rLo < rHi) {
          const mid = (rLo + rHi) >>> 1;
          if ((scenes[mid] as ReviewScene).startMs <= at) rLo = mid + 1;
          else rHi = mid;
        }
        right = rLo - 1;
      }
    }

    for (let i = left; i <= right; i++) {
      (groups[i] as VideoReviewNote[]).push(note);
    }
  }
  return groups;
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
