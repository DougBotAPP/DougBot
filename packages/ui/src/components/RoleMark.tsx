import type { CSSProperties } from "react";
import { gradientOf } from "../agent/gradients";
import { cx } from "../cx";
import { Icon, type IconName, icons } from "../icons/Icon";
import type { AgentColor } from "./AgentLook";

/**
 * A color's face as a `background-image`: DougBot's glass (the color's gradient, a light on its top and its depth
 * at the foot, as a widget's bars). Every color pick (a role, a project, an agent group) and a role's mark draw it,
 * so they match.
 */
export function colorFace(color: string, _cells = 8): string {
  const [top, bottom] = gradientOf(color as AgentColor);
  return `linear-gradient(180deg, rgba(255, 255, 255, 0.42), rgba(255, 255, 255, 0) 45%, rgba(0, 0, 0, 0.3)), linear-gradient(160deg, ${top}, ${bottom})`;
}

/** Icon size for a mark `size` px wide: the icon at most about 70% of it, never crammed. */
const iconSize = (size: number) =>
  size <= 16 ? 10 : size <= 20 ? 12 : size <= 28 ? 16 : size <= 40 ? 20 : Math.round(size * 0.47);

/**
 * A workspace role's mark (ADR 0085): the role's color in a full circle (never a people tile or an agent's cut
 * corner), its icon in white on top. Decorative: the role's name is always beside it.
 */
export function RoleMark({
  color,
  icon,
  size = 26,
  className,
}: {
  /** One of the agents' colors (roles never use sky). */
  color: string;
  icon: string;
  size?: number;
  className?: string;
}) {
  const px = iconSize(size);
  const name = Object.hasOwn(icons, icon) ? (icon as IconName) : "shield";
  const style = { width: size, height: size, backgroundImage: colorFace(color) };
  return (
    <span className={cx("ac-rolemark", className)} style={style as CSSProperties} aria-hidden="true">
      {px <= 20 ? (
        <Icon name={name} size={px as 14 | 16 | 18 | 20} />
      ) : (
        <Icon name={name} size={20} style={{ width: px, height: px }} />
      )}
    </span>
  );
}
