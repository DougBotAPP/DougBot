import type { VideoReviewNote } from "@dougbot/client";

/** Number of neighboring full-resolution slides kept mounted on each side of the active slide. */
export const DESIGN_SLIDE_WINDOW = 1;

/** Whether a 1-based slide page sits within the active pager window and should mount its full-res image. */
export function isDesignSlideMounted(page: number, activeSlide: number, radius = DESIGN_SLIDE_WINDOW): boolean {
  return Math.abs(page - activeSlide) <= radius;
}

/** Pre-indexed per-slide lookups for a design review version, avoiding repeated O(N) scans across all slides. */
export interface DesignSlideIndex {
  readonly missingSet: ReadonlySet<number>;
  readonly pinsByPage: ReadonlyMap<number, VideoReviewNote[]>;
  readonly openByPage: ReadonlyMap<number, number>;
}

/** Builds per-slide pin lists, open-note counts, and missing-page lookup in a single pass. */
export function buildDesignSlideIndex(
  missingPages: readonly number[],
  notes: readonly VideoReviewNote[],
): DesignSlideIndex {
  const missingSet = new Set(missingPages);
  const pinsByPage = new Map<number, VideoReviewNote[]>();
  const openByPage = new Map<number, number>();
  for (const note of notes) {
    if (note.page === null) continue;
    if (note.x !== null && note.y !== null) {
      const list = pinsByPage.get(note.page);
      if (list) list.push(note);
      else pinsByPage.set(note.page, [note]);
    }
    if (!note.sent) {
      openByPage.set(note.page, (openByPage.get(note.page) ?? 0) + 1);
    }
  }
  return { missingSet, pinsByPage, openByPage };
}
