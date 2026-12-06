/**
 * The ground behind the status bar on a screen that scrolls with no bar of its own (pure: unit-tested). With nothing
 * there, a page scrolled up (or a title grown at the largest text size) draws its words under the clock and the
 * battery. `StatusBarBackdrop` lays the page's own color over the status bar's height and fades it into the page.
 */

/** How far the backdrop fades into the page under the status bar, so words slide under it rather than being cut. */
export const BACKDROP_FADE = 16;
/** The scroll over which it comes in: at rest, a sky or a logo under the clock stays seen. */
export const BACKDROP_IN = 8;

/** The backdrop's opacity at a scroll offset: none at rest (or pulled down), whole once the page moved `BACKDROP_IN`. */
export function backdropOpacity(offset: number): number {
  "worklet";
  if (!Number.isFinite(offset) || offset <= 0) return 0;
  return Math.min(1, offset / BACKDROP_IN);
}
