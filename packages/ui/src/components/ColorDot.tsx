import type { CSSProperties } from "react";
import { gradientOf } from "../agent/gradients";
import { cx } from "../cx";
import type { AgentColor } from "./AgentLook";

function mixHex(a: string, b: string, k: number): string {
  const pa = Number.parseInt(a.slice(1, 7), 16);
  const pb = Number.parseInt(b.slice(1, 7), 16);
  const ch = (shift: number) =>
    Math.round(((pa >> shift) & 255) + (((pb >> shift) & 255) - ((pa >> shift) & 255)) * k)
      .toString(16)
      .padStart(2, "0");
  return `#${ch(16)}${ch(8)}${ch(0)}`;
}

/** A color's dot as one flat tone: the middle of the five its dither is drawn in (`mixHex(bottom, top, 0.5)`). */
export const dotTone = (color: string) => {
  const [top, bottom] = gradientOf(color as AgentColor);
  return mixHex(bottom, top, 0.5);
};

/**
 * A small dot in one of the agents' colors, in an icon's box so it lines up where an icon would (a task's project on
 * its card, in a menu row, on a filter chip). No color: a hollow ring ("Sem projeto"). Decorative: its name is always
 * beside it. The box follows its place (`--dot-box`, 14 by default), the dot is 8 (`--dot-size`).
 */
export function ColorDot({ color, className }: { color?: string | null; className?: string }) {
  return (
    <span
      className={cx("ac-colordot", className)}
      data-none={color ? undefined : ""}
      style={color ? ({ "--dot": dotTone(color) } as CSSProperties) : undefined}
      aria-hidden="true"
    />
  );
}
