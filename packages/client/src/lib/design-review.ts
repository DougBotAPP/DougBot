import { addToGroup } from "@dougbot/ui/groups";
import type { VideoReviewNote } from "../video-reviews/types";

/** One version in slide order. The web leads with general notes, the phone ends with them.
 * Every slide note gets a number, including ones without a point. Only points draw pins. */
export function designNotes(source: readonly VideoReviewNote[], version: number, whole: "first" | "last") {
  const general = whole === "first" ? 0 : Number.POSITIVE_INFINITY;
  const notes = source.filter((n) => n.version === version).sort((a, b) => (a.page ?? general) - (b.page ?? general));
  const numbers = new Map<string, number>();
  const pending = new Map<number, number>();
  const pins = new Map<number, VideoReviewNote[]>();
  let number = 0;
  let unsent = false;
  for (const note of notes) {
    const { page, sent } = note;
    if (!sent) unsent = true;
    if (page === null) continue;
    numbers.set(note.id, ++number);
    if (!sent) pending.set(page, (pending.get(page) ?? 0) + 1);
    if (note.x !== null && note.y !== null) addToGroup(pins, page, note);
  }
  return { notes, numbers, unsent, pending, pins };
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
