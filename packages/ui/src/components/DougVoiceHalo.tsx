import { type CSSProperties, memo, type ReactNode } from "react";
import { cx } from "../cx";

export interface DougVoiceHaloProps {
  children: ReactNode;
  level: number;
  active: boolean;
  className?: string;
}

const CRESTS = [10, 7, 5, 8, 13, 9, 6, 4, 8, 12, 9, 14, 17, 12, 7, 10, 5, 4, 7, 13, 10, 6, 8, 14];

const Rays = memo(function Rays() {
  return (
    <svg
      className="ac-voice-halo__rays"
      viewBox="-84 -84 168 168"
      aria-hidden="true"
      focusable="false"
      strokeLinecap="round"
      strokeWidth="4"
      strokeDasharray="1 2"
    >
      {CRESTS.concat(CRESTS).map((height, index) => {
        const angle = (index * 180) / CRESTS.length;
        return <path key={angle} transform={`rotate(${angle})`} d={`M0 -64v-${height}`} pathLength="1" />;
      })}
    </svg>
  );
});

export function DougVoiceHalo({ children, level, active, className }: DougVoiceHaloProps) {
  const power = active && Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  return (
    <span
      className={cx("ac-voice-halo", className)}
      data-active={active || undefined}
      style={{ "--voice-level": power } as CSSProperties}
    >
      <Rays />
      {children}
    </span>
  );
}
