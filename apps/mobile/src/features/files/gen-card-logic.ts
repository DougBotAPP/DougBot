/** The generated picture's card (`GenCard`, ADR doug-0011 addendum 2026-12-08): its shape, without React Native. */

/** The card's width in a message: the column's, up to 320, never so wide a tall picture passes 400 high. */
export function genCardWidth(column: number, ratio: number): number {
  return Math.round(Math.min(column || 300, Math.max(264, Math.min(320, 400 * ratio))));
}
