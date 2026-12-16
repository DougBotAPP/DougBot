/**
 * An aspect drawn as its shape beside the numbers, as the Zim Studio's picker does: the longer side fills the box, so
 * 21:9 reads wider than 16:9 before it's read.
 */
export function AspectShape({ ratio }: { ratio: string }) {
  const [w, h] = ratio.split(":").map(Number);
  if (!w || !h) return null;
  const scale = 13 / Math.max(w, h);
  return (
    <svg className="media-aspect" viewBox="0 0 14 14" aria-hidden="true">
      <rect
        x={(14 - w * scale) / 2}
        y={(14 - h * scale) / 2}
        width={w * scale}
        height={h * scale}
        rx={1.5}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.25}
      />
    </svg>
  );
}
