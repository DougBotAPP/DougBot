import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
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

const MIN_FRACTION_DELTA = 0.0005;

const changedMeaningfully = (prev: number | null, next: number, width: number) => {
  if (prev === null) return true;
  if (next === prev) return false;
  if (next === 0 || next === 1) return true;
  const minDelta = width > 0 ? Math.max(MIN_FRACTION_DELTA, 0.5 / width) : MIN_FRACTION_DELTA;
  return Math.abs(next - prev) >= minDelta;
};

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
  const hoverRef = useRef<number | null>(null);
  const [drag, setDrag] = useState(false);
  const rectRef = useRef<{ left: number; width: number } | null>(null);
  const hoverRaf = useRef(0);
  const pendingHoverX = useRef<number | null>(null);
  const dragRaf = useRef(0);
  const pendingDragX = useRef<number | null>(null);
  const draggingRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const tipRef = useRef(tip);
  tipRef.current = tip;

  const cancelHover = () => {
    if (hoverRaf.current !== 0) {
      cancelAnimationFrame(hoverRaf.current);
      hoverRaf.current = 0;
    }
    pendingHoverX.current = null;
  };

  useEffect(
    () => () => {
      if (hoverRaf.current !== 0) {
        cancelAnimationFrame(hoverRaf.current);
        hoverRaf.current = 0;
      }
      pendingHoverX.current = null;
      dragCleanupRef.current?.();
    },
    [],
  );

  const readRect = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const next = { left: r.left, width: r.width };
    rectRef.current = next;
    return next;
  };
  const at = (el: HTMLElement, x: number) => {
    const r = rectRef.current ?? readRect(el);
    return r.width > 0 ? clamp((x - r.left) / r.width) : 0;
  };
  const clearHover = () => {
    if (hoverRef.current !== null) {
      hoverRef.current = null;
      setHover(null);
    }
  };
  const updateHover = (next: number, width: number) => {
    if (!changedMeaningfully(hoverRef.current, next, width)) return;
    hoverRef.current = next;
    setHover(next);
  };
  const onHoverMove = (e: PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current || e.pointerType !== "mouse" || !tipRef.current) return;
    const el = e.currentTarget;
    pendingHoverX.current = e.clientX;
    if (hoverRaf.current !== 0) return;
    hoverRaf.current = requestAnimationFrame(() => {
      hoverRaf.current = 0;
      const x = pendingHoverX.current;
      if (x === null) return;
      pendingHoverX.current = null;
      const r = rectRef.current ?? readRect(el);
      const next = r.width > 0 ? clamp((x - r.left) / r.width) : 0;
      updateHover(next, r.width);
    });
  };
  const onHoverLeave = () => {
    cancelHover();
    if (!draggingRef.current) {
      rectRef.current = null;
      clearHover();
    }
  };
  const grab = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragCleanupRef.current?.();
    cancelHover();
    const el = e.currentTarget;
    el.focus({ preventScroll: true });
    draggingRef.current = true;
    setDrag(true);
    const rect = readRect(el);
    const initial = rect.width > 0 ? clamp((e.clientX - rect.left) / rect.width) : 0;
    let lastSent = initial;
    onChangeRef.current(initial, false);
    const move = (ev: globalThis.PointerEvent) => {
      pendingDragX.current = ev.clientX;
      if (dragRaf.current !== 0) return;
      dragRaf.current = requestAnimationFrame(() => {
        dragRaf.current = 0;
        const x = pendingDragX.current;
        if (x === null) return;
        pendingDragX.current = null;
        const r = rectRef.current ?? readRect(el);
        const v = r.width > 0 ? clamp((x - r.left) / r.width) : 0;
        if (!changedMeaningfully(lastSent, v, r.width)) return;
        lastSent = v;
        if (tipRef.current) updateHover(v, r.width);
        onChangeRef.current(v, false);
      });
    };
    const teardown = () => {
      if (dragRaf.current !== 0) {
        cancelAnimationFrame(dragRaf.current);
        dragRaf.current = 0;
      }
      pendingDragX.current = null;
      draggingRef.current = false;
      rectRef.current = null;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (dragCleanupRef.current === teardown) dragCleanupRef.current = null;
    };
    const up = (ev: globalThis.PointerEvent) => {
      const finalVal = at(el, ev.clientX);
      teardown();
      onChangeRef.current(finalVal, true);
      setDrag(false);
      clearHover();
    };
    dragCleanupRef.current = teardown;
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
      onPointerEnter={(e) => {
        if (!draggingRef.current) readRect(e.currentTarget);
      }}
      onPointerDown={grab}
      onPointerMove={onHoverMove}
      onPointerLeave={onHoverLeave}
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
