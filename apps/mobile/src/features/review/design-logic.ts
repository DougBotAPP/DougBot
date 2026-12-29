import type { VideoReview, VideoReviewNote, VideoReviewSummary, VideoReviewVersion } from "@dougbot/client";
import { safeFileName } from "../files/logic";

/*
 * A design piece in review on the phone (docs/adr/doug-0010-design-review.md): the rules its screens share, with no
 * React in them. Notes sit on a slide and a point of it; the ones on a slide are numbered pins, in the server's order.
 */

/** Preview widths requested from the server (`DESIGN_PREVIEW_WIDTHS`): list thumbs, hero card, full screen. */
export const DESIGN_THUMB_WIDTH = 320;
export const DESIGN_HERO_WIDTH = 720;
export const DESIGN_SCREEN_WIDTH = 1200;

export type ReviewThumbnailKind =
  | { kind: "design-image"; showPlay: false }
  | { kind: "design-empty"; showPlay: false }
  | { kind: "video"; showPlay: true };

/** How a list row or hero card draws a review's thumbnail: design pieces show their first slide with no play button. */
export function reviewThumbnailKind(review: Pick<VideoReviewSummary, "medium" | "cover">): ReviewThumbnailKind {
  if (review.medium === "design") {
    return { kind: review.cover ? "design-image" : "design-empty", showPlay: false };
  }
  return { kind: "video", showPlay: true };
}

/** A design review's first-slide preview address (works for every member, doug-0014, and serves a cached light copy). */
export function designCoverUrl(
  pageUrl:
    | ((orgId: string, reviewId: string, version: number, page: number, options?: { w?: number }) => string)
    | undefined,
  orgId: string,
  review: Pick<VideoReviewSummary, "id" | "medium" | "cover" | "version" | "coverVersion">,
  width = DESIGN_THUMB_WIDTH,
): string {
  if (review.medium !== "design" || !review.cover || !pageUrl) return "";
  return pageUrl(orgId, review.id, review.coverVersion ?? review.version, 1, { w: width });
}

export type DesignSlideState = "removed" | "loading" | "ready";

/** What a slide slot shows: removed on 404 or deleted artifact, loading until decoded, else the slide itself. */
export function designSlideState(input: { removed: boolean; failed: boolean; loaded: boolean }): DesignSlideState {
  if (input.removed || input.failed) return "removed";
  if (input.loaded) return "ready";
  return "loading";
}

/** The next slide of this version and the matching slide of neighboring versions to prefetch in the background. */
export function designPrefetchTargets(
  review: Pick<VideoReview, "versions">,
  version: number,
  slide: number,
): { version: number; page: number }[] {
  const out: { version: number; page: number }[] = [];
  let cur: VideoReviewVersion | undefined;
  let best1: VideoReviewVersion | undefined;
  let best1Dist = Number.POSITIVE_INFINITY;
  let best2: VideoReviewVersion | undefined;
  let best2Dist = Number.POSITIVE_INFINITY;

  for (let i = 0; i < review.versions.length; i++) {
    const v = review.versions[i];
    if (!v) continue;
    if (v.version === version) {
      if (cur === undefined) cur = v;
      continue;
    }
    if (v.pages.length === 0) continue;
    const dist = Math.abs(v.version - version);
    if (best1 === undefined || dist < best1Dist) {
      best2 = best1;
      best2Dist = best1Dist;
      best1 = v;
      best1Dist = dist;
    } else if (best2 === undefined || dist < best2Dist) {
      best2 = v;
      best2Dist = dist;
    }
  }

  if (cur && slide < cur.pages.length && !cur.missingPages?.includes(slide + 1)) {
    out.push({ version, page: slide + 1 });
  }
  if (best1) {
    const page = Math.min(slide, best1.pages.length);
    if (!best1.missingPages?.includes(page)) out.push({ version: best1.version, page });
  }
  if (best2) {
    const page = Math.min(slide, best2.pages.length);
    if (!best2.missingPages?.includes(page)) out.push({ version: best2.version, page });
  }
  return out;
}

/** A version's notes: by slide, the whole piece's last. */
export function designNotesOf(notes: VideoReviewNote[], version: number): VideoReviewNote[] {
  return notes
    .filter((n) => n.version === version)
    .sort((a, b) => (a.page ?? Number.POSITIVE_INFINITY) - (b.page ?? Number.POSITIVE_INFINITY));
}

/** Each pinned note's number (1, 2…), as the pins and the list show it: notes on a slide, in order. */
export function pinNumbers(notes: VideoReviewNote[]): Map<string, number> {
  const out = new Map<string, number>();
  let n = 0;
  for (const note of notes) if (note.page !== null) out.set(note.id, ++n);
  return out;
}

/** The pins on one slide: notes there with a point. */
export const pinsOn = (notes: VideoReviewNote[], page: number) =>
  notes.filter((n) => n.page === page && n.x !== null && n.y !== null);

/** Notes not yet sent on one slide: the strip's count. */
export function openOn(notes: VideoReviewNote[], page: number): number {
  let count = 0;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (n && n.page === page && !n.sent) count++;
  }
  return count;
}

/** One version of the piece, the newest when it isn't listed. */
export const designVersion = (review: Pick<VideoReview, "versions">, version: number) =>
  review.versions.find((v) => v.version === version) ?? review.versions.at(-1);

/** Whether a version opens in the editor: it has its page, is the newest, and is in review or approved (replaced then). */
export const editable = (review: Pick<VideoReview, "versions" | "status" | "version">, version: number) =>
  Boolean(designVersion(review, version)?.source) &&
  (review.status === "in_review" || review.status === "approved") &&
  version === review.version;

/** A version's page, from one of its slides' address (`…/versions/{v}/pages/{n}` → `…/versions/{v}/source`). */
export const sourceUrlOf = (pageUrl: string) => pageUrl.replace(/\/pages\/\d+(?:\?.*)?$/, "/source");

/** A number kept between two ends, for the editor's steppers. */
export const clampStep = (v: number, step: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Math.round(v + step)));

/** Whether this design slide exists in `version` and hasn't been trashed/removed. */
export function canDownloadDesignSlide(
  v: Pick<VideoReviewVersion, "pages" | "missingPages"> | undefined,
  slide: number,
): boolean {
  return Boolean(v?.pages[slide - 1]) && !(v?.missingPages ?? []).includes(slide);
}

/** Whether the design version has at least two slides and at least one non-missing slide to bundle as a `.zip`. */
export function canDownloadDesignZip(v: Pick<VideoReviewVersion, "pages" | "missingPages"> | undefined): boolean {
  return (v?.pages.length ?? 0) > 1 && Boolean(v?.pages.some((_, i) => !(v.missingPages ?? []).includes(i + 1)));
}

/** Download file name for one design slide (matches the web's naming when multi-slide, concise when single-slide). */
export function designDownloadFileName(
  title: string,
  version: number,
  slide: number,
  totalSlides: number,
  ext = "png",
): string {
  return totalSlides <= 1
    ? safeFileName(`${title} V${version}.${ext}`, `design-v${version}.${ext}`)
    : safeFileName(`${title} V${version} ${slide}.${ext}`, `slide-${slide}.${ext}`);
}

/** Download file name for the `.zip` archive of all slides in a design review version. */
export function designZipFileName(title: string, version: number): string {
  return safeFileName(`${title} V${version}.zip`, `design-v${version}.zip`);
}

/** Download file name for a video review version. */
export function videoDownloadFileName(title: string, version: number, ext = "mp4"): string {
  return safeFileName(`${title} V${version}.${ext}`, `video-v${version}.${ext}`);
}

/** URL for downloading every slide of a design review version as a `.zip` archive (matching the web). */
export function designZipUrl(
  pagesZipUrl: ((orgId: string, reviewId: string, version: number, options?: { name?: string }) => string) | undefined,
  pageUrl:
    | ((orgId: string, reviewId: string, version: number, page: number, options?: { w?: number }) => string)
    | undefined,
  orgId: string,
  reviewId: string,
  version: number,
  title: string,
): string {
  const name = `${title} V${version}`;
  const direct = pagesZipUrl?.(orgId, reviewId, version, { name });
  if (direct) return direct;
  const firstPage = pageUrl?.(orgId, reviewId, version, 1);
  if (!firstPage) return "";
  const [path, query] = firstPage.split("?");
  if (!path) return "";
  return `${path.replace(/\/pages\/1$/, "/pages.zip")}?${query ? `${query}&` : ""}name=${encodeURIComponent(name)}`;
}

/** Sniffs JPEG, WebP, or defaults to PNG from the first bytes of a downloaded design slide. */
export function sniffImageFormat(bytes: Uint8Array): {
  ext: "jpg" | "png" | "webp";
  mime: "image/jpeg" | "image/png" | "image/webp";
} {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  return { ext: "png", mime: "image/png" };
}

/** Replaces a file name's trailing extension (or appends it if missing) and keeps it filesystem-safe. */
export function replaceFileExtension(name: string, ext: string): string {
  const cleanExt = ext.replace(/^\.+/, "");
  const stem = name.replace(/\.[a-zA-Z0-9]+$/, "");
  return cleanExt ? safeFileName(`${stem}.${cleanExt}`, `file.${cleanExt}`) : safeFileName(stem);
}
