import { type KeyboardEvent, type PointerEvent, useState } from "react";
import { cx } from "../cx";

/** "0:07", "12:05", "1:02:09": where a video or a sound is. */
export const clock = (seconds: number) => {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};

export const clamp = (x: number) => Math.max(0, Math.min(1, x));

/** A slider drawn as a rail (a player's timeline, its volume): pointer drag, arrows, a hover time when `tip` is given. */
export function Rail({
  value,
  buffered,
  label,
  valueText,
  max,
  now,
  onChange,
  onStep,
  tip,
  className,
}: {
  value: number;
  buffered?: number;
  label: string;
  valueText: string;
  max: number;
  now: number;
  onChange: (value: number, final: boolean) => void;
  onStep: (direction: 1 | -1) => void;
  tip?: (at: number) => string;
  className?: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState(false);
  const at = (el: HTMLElement, x: number) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 ? clamp((x - r.left) / r.width) : 0;
  };
  const grab = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    el.focus({ preventScroll: true });
    setDrag(true);
    onChange(at(el, e.clientX), false);
    const move = (ev: globalThis.PointerEvent) => {
      const v = at(el, ev.clientX);
      setHover(v);
      onChange(v, false);
    };
    const up = (ev: globalThis.PointerEvent) => {
      onChange(at(el, ev.clientX), true);
      setDrag(false);
      setHover(null);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    const up = e.key === "ArrowRight" || e.key === "ArrowUp";
    const down = e.key === "ArrowLeft" || e.key === "ArrowDown";
    const step = up ? 1 : down ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    onStep(step);
  };
  const shown = hover ?? null;
  return (
    <div
      className={cx("ac-video__rail", className)}
      data-drag={drag || undefined}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={Math.round(max)}
      aria-valuenow={Math.round(now)}
      aria-valuetext={valueText}
      onPointerDown={grab}
      onPointerMove={(e) => !drag && e.pointerType === "mouse" && setHover(at(e.currentTarget, e.clientX))}
      onPointerLeave={() => !drag && setHover(null)}
      onKeyDown={keys}
    >
      <span className="ac-video__line">
        {buffered !== undefined && <span className="ac-video__buffered" style={{ width: `${buffered * 100}%` }} />}
        <span className="ac-video__filled" style={{ width: `${value * 100}%` }} />
        <span className="ac-video__knob" style={{ left: `${value * 100}%` }} />
      </span>
      {tip && shown !== null && (
        <span className="ac-video__tip" style={{ left: `${shown * 100}%` }} aria-hidden="true">
          {tip(shown)}
        </span>
      )}
    </div>
  );
}
