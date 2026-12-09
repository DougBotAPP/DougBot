/** The generated picture's card (`GenCard`, ADR doug-0011 addendum 2026-12-08): its shape, without React Native. */

/** "16:9" as a width over a height; a square when it says nothing we can read. */
export function aspectRatio(aspect: string | null | undefined): number {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(aspect ?? "");
  const w = Number(m?.[1]);
  const h = Number(m?.[2]);
  return w > 0 && h > 0 ? w / h : 1;
}

/** The card's width in a message: the column's, up to 360, never so wide a tall picture passes 440 high. */
export function genCardWidth(column: number, ratio: number): number {
  return Math.round(Math.min(column || 300, Math.max(264, Math.min(360, 440 * ratio))));
}
