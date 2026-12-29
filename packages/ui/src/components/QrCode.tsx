import { useMemo } from "react";
import { encode } from "uqr";

/** A QR code: dark modules on white whatever the theme, which phone cameras read best. */
export function QrCode({ text, label }: { text: string; label: string }) {
  const { size, path } = useMemo(() => {
    const { size: n, data } = encode(text, { ecc: "M", border: 2 });
    const parts: string[] = [];
    for (let y = 0; y < data.length; y++) {
      const row = data[y];
      if (!row) continue;
      for (let x = 0; x < row.length; x++) {
        if (row[x]) parts.push(`M${x} ${y}h1v1h-1z`);
      }
    }
    return { size: n, path: parts.join("") };
  }, [text]);
  return (
    <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
