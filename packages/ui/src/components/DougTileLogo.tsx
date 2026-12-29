import { type CSSProperties, memo } from "react";
import { DOUG_COLOR_HEX, type DougColor, dougLogoUrl, isDougColor } from "../brand/doug-colors";
import { cx } from "../cx";

export interface DougTileLogoProps {
  /** The workspace's Doug color (`assignDougColors`); an unknown value draws the brand's green. */
  color: DougColor;
  /** Its side, in pixels. */
  size?: number;
  /** The Doug is working now: a ring in its color (still when the person asked for less motion). */
  live?: boolean;
  /** What it stands for, read aloud ("Doug de Acme"); absent, decoration beside a name that says it. */
  label?: string;
  className?: string;
}

/**
 * One workspace's Doug in Doug Central (docs/adr/doug-0212-doug-central.md): the official logo in that workspace's
 * color, so the person tells each workspace's Doug apart at a glance. A picture, decoded once per color.
 */
export const DougTileLogo = memo(function DougTileLogo({
  color,
  size = 40,
  live = false,
  label,
  className,
}: DougTileLogoProps) {
  const shown: DougColor = isDougColor(color) ? color : "green";
  const style = { "--doug-tile-size": `${size}px`, "--doug-tile-color": DOUG_COLOR_HEX[shown] } as CSSProperties;
  return (
    <span
      className={cx("db-doug-tile", live && "db-doug-tile--live", className)}
      style={style}
      data-color={shown}
      role="img"
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <img
        className="db-doug-tile__logo"
        src={dougLogoUrl(shown)}
        width={size}
        height={size}
        alt=""
        draggable={false}
        decoding="async"
      />
      {live ? <span className="db-doug-tile__live" /> : null}
    </span>
  );
});
