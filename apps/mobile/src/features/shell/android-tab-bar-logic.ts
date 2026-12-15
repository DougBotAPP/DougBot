/**
 * Pure layout for Android's floating glass tab bar (`AndroidGlassTabBar`): the pill's shape, whether the round search
 * stands apart beside it, and where the active capsule sits. Kept apart so it is unit-tested and safe on the UI thread.
 */

/** The pill's corner radius (half its height), its inner side padding and the gap between places, in dp. */
export const ANDROID_TAB_PILL_RADIUS = 32;
export const ANDROID_TAB_PILL_PAD_X = 5;
export const ANDROID_TAB_PILL_GAP = 2;

/** The most places the pill holds with the round search beside it, as on iOS 26. */
const PLACES_BESIDE_SEARCH = 4;

/** Whether the round search orb stands apart beside the pill: there is room for it with four places or fewer. */
export function androidShowSearchOrb(placesCount: number): boolean {
  return Number.isFinite(placesCount) && placesCount <= PLACES_BESIDE_SEARCH;
}

/**
 * The active capsule's width and its offset from the pill's inner start, for the place at `slotIndex` of `count` in a
 * pill `pillWidth` wide. Anything not finite reads as nothing (a zero-width capsule at the start), never `NaN`.
 */
export function androidActivePillFrame(
  slotIndex: number,
  count: number,
  pillWidth: number,
): { slotWidth: number; targetX: number } {
  "worklet";
  const n = Number.isFinite(count) && count >= 1 ? Math.floor(count) : 1;
  const width = Number.isFinite(pillWidth) && pillWidth > 0 ? pillWidth : 0;
  const slot = Number.isFinite(slotIndex) && slotIndex > 0 ? Math.min(Math.floor(slotIndex), n - 1) : 0;
  const inner = Math.max(0, width - ANDROID_TAB_PILL_PAD_X * 2 - ANDROID_TAB_PILL_GAP * (n - 1));
  const slotWidth = inner / n;
  const targetX = slotWidth > 0 ? slot * (slotWidth + ANDROID_TAB_PILL_GAP) : 0;
  return { slotWidth, targetX };
}
