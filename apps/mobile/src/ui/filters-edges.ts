/** Which ends of a chip row fade: the side with more chips past it (2 points of slack against rounding). */
export function fadesOf(width: number, content: number, x: number): { left: boolean; right: boolean } {
  if (!width || content <= width + 2) return { left: false, right: false };
  return { left: x > 2, right: x < content - width - 2 };
}
