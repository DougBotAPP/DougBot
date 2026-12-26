import { Group, LinearGradient, Path, Skia, vec } from "@shopify/react-native-skia";
import { useEffect, useMemo } from "react";

/**
 * A shape filled as a piece of glass (ADR 0135, the web's `.wk-*` in doug.css): the color at `density`'s strength,
 * a light on its top and a little depth at its foot, and the shape's clean outline. No dither (the owner, 27 November
 * 2026: "troca tudo que é pixel pela nossa ID visual"). Drawn inside a Skia `Canvas`, at (`x`, `y`); `shape` and
 * `outline` are SVG path data in the box's own coordinates (`outline` defaults to `shape`). `cell` is kept for
 * callers.
 */
export function DitherShape({
  x = 0,
  y = 0,
  width,
  height,
  shape,
  outline,
  fill,
  stroke,
  strokeWidth = 1.5,
  density = 0.55,
}: {
  x?: number;
  y?: number;
  width: number;
  height: number;
  shape: string;
  outline?: string;
  fill: string;
  stroke?: string;
  strokeWidth?: number;
  density?: number;
  cell?: number;
}) {
  const body = useMemo(() => Skia.Path.MakeFromSVGString(shape), [shape]);
  const ownLine = useMemo(() => (outline ? Skia.Path.MakeFromSVGString(outline) : null), [outline]);
  const line = outline ? ownLine : body;
  useEffect(() => () => body?.dispose?.(), [body]);
  useEffect(() => () => ownLine?.dispose?.(), [ownLine]);
  if (width <= 0 || height <= 0) return null;
  return (
    <Group transform={[{ translateX: x }, { translateY: y }]}>
      {body ? (
        <Group>
          <Path path={body} color={fill} opacity={Math.max(0.12, Math.min(1, density))} />
          <Path path={body}>
            <LinearGradient
              start={vec(0, 0)}
              end={vec(0, height)}
              colors={["rgba(255,255,255,0.38)", "rgba(255,255,255,0)", "rgba(0,0,0,0.16)"]}
              positions={[0, 0.45, 1]}
            />
          </Path>
        </Group>
      ) : null}
      {line && stroke ? (
        <Path path={line} color={stroke} style="stroke" strokeWidth={strokeWidth} strokeJoin="round" />
      ) : null}
    </Group>
  );
}
