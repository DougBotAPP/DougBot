/**
 * The numbers behind Android's edge swipe back, made to feel like the iPhone's interactive pop: a drag that starts at
 * the screen's left edge carries the page with the finger, and letting go either finishes the trip back or settles the
 * page where it was. Pure worklets, safe on the UI thread with any number a gesture may hand over (`NaN`, infinities,
 * a zero width while the window measures).
 */

/** How far from the left edge, in points, a drag may start to take the page back. */
export const EDGE_ZONE_PX = 36;
/** The share of the screen's width past which letting go goes back. */
export const COMMIT_DISTANCE_RATIO = 0.3;
/** A flick to the right this fast (points per second) goes back whatever the distance. */
export const COMMIT_VELOCITY_X = 650;
/** How dark the page underneath starts, fading out as the page slides away. */
export const SCRIM_MAX_OPACITY = 0.26;

/** A number kept inside 0…1, and 0 for anything that isn't one. */
export function clamp01(value: number): number {
  "worklet";
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** How far the page has travelled toward going back, 0 at rest and 1 at the screen's right edge. */
export function swipeBackProgress(tx: number, width: number): number {
  "worklet";
  if (!Number.isFinite(tx) || !Number.isFinite(width) || width <= 0) return 0;
  return clamp01(tx / width);
}

/** Whether letting go at `tx` moving at `vx` finishes going back: a flick right, or a drag past the threshold. */
export function shouldCommitSwipeBack(tx: number, vx: number, width: number): boolean {
  "worklet";
  if (!Number.isFinite(tx) || !Number.isFinite(width) || width <= 0 || tx <= 0) return false;
  const speed = Number.isFinite(vx) ? vx : 0;
  if (speed >= COMMIT_VELOCITY_X) return true;
  // A flick back to the left keeps the page, wherever it was let go.
  if (speed <= -COMMIT_VELOCITY_X) return false;
  return tx / width >= COMMIT_DISTANCE_RATIO;
}

/** The dimming over what the page uncovers, darkest at rest and gone once the page has left. */
export function swipeBackScrimOpacity(progress: number): number {
  "worklet";
  return SCRIM_MAX_OPACITY * (1 - clamp01(progress));
}
