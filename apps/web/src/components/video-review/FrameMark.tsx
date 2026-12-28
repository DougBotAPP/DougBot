import type { VideoReviewNote } from "@dougbot/client";
import { type KeyboardEvent, type MouseEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import type { ReviewWords } from "./words";
import "./frame-mark.css";

export type FrameSpot = Pick<VideoReviewNote, "x" | "y" | "areaWidth" | "areaHeight">;
export type FrameBox = Pick<DOMRect, "left" | "top" | "width" | "height"> & { boxWidth: number; boxHeight: number };
type Point = { x: number; y: number };

/** The visible frame in the player's coordinates, excluding the bars left by object-fit: contain. */
export function frameBoxOf(video: HTMLVideoElement | null): FrameBox | null {
  const box = video?.parentElement?.getBoundingClientRect();
  const own = video?.getBoundingClientRect();
  if (!video || !box?.width || !box.height || !own?.width || !own.height || !video.videoWidth || !video.videoHeight)
    return null;
  const scale = Math.min(own.width / video.videoWidth, own.height / video.videoHeight);
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  return {
    boxWidth: box.width,
    boxHeight: box.height,
    left: own.left - box.left + (own.width - width) / 2,
    top: own.top - box.top + (own.height - height) / 2,
    width,
    height,
  };
}

const clamp = (n: number, inset = 0) => Math.min(1 - inset, Math.max(inset, n));

export function pointOnFrame(
  event: MouseEvent<HTMLDivElement>,
  frame: FrameBox | null,
  clip = false,
  cachedBox?: Pick<DOMRect, "left" | "top">,
) {
  if (!frame) return null;
  const box = cachedBox ?? event.currentTarget.getBoundingClientRect();
  const x = (event.clientX - box.left - frame.left) / frame.width;
  const y = (event.clientY - box.top - frame.top) / frame.height;
  if (!clip && (x < 0 || y < 0 || x > 1 || y > 1)) return null;
  return { x: clamp(x), y: clamp(y) };
}

function rectangle(start: Point, end: Point, frame: FrameBox): FrameSpot | null {
  const areaWidth = Math.abs(start.x - end.x);
  const areaHeight = Math.abs(start.y - end.y);
  if (areaWidth * frame.width < 5 || areaHeight * frame.height < 5) return null;
  return { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2, areaWidth, areaHeight };
}

type Drag = { id: number; start: Point; resume: boolean; box: Pick<DOMRect, "left" | "top"> };
type Cursor = Point & { areaWidth?: number; areaHeight?: number };

export function cursorLabel({ x, y, areaWidth, areaHeight }: Cursor, w: ReviewWords) {
  const pct = (n: number) => Math.round(n * 100);
  const centre = w.areaCentre(pct(x), pct(y));
  return areaWidth && areaHeight ? `${centre}. ${w.areaSize(pct(areaWidth), pct(areaHeight))}` : centre;
}

function arrow(cursor: Cursor, e: KeyboardEvent): Cursor {
  const dx = e.key === "ArrowLeft" ? -0.05 : e.key === "ArrowRight" ? 0.05 : 0;
  const dy = e.key === "ArrowUp" ? -0.05 : e.key === "ArrowDown" ? 0.05 : 0;
  const { x, y, areaWidth, areaHeight } = cursor;
  if (e.shiftKey) {
    // Grow from a pin in any direction. Once an area exists, left/up shrink it.
    const width = clamp((areaWidth ?? 0.1) + dx);
    const height = clamp((areaHeight ?? 0.1) + dy);
    if (width < 0.01 || height < 0.01) return { x, y };
    return { x: clamp(x, width / 2), y: clamp(y, height / 2), areaWidth: width, areaHeight: height };
  }
  return { ...cursor, x: clamp(x + dx, (areaWidth ?? 0) / 2), y: clamp(y + dy, (areaHeight ?? 0) / 2) };
}

/** A drag only changes the draft on release. Touch stays with the browser for scrolling, zooming and taps. */
export function useFrameSelection(
  video: HTMLVideoElement | null,
  frame: FrameBox | null,
  enabled: boolean,
  select: (spot: FrameSpot | null) => void,
) {
  const drag = useRef<Drag | null>(null);
  const skipClick = useRef(false);
  const [preview, setPreview] = useState<FrameSpot | null>(null);
  const [cursor, setCursor] = useState<Cursor | null>(null);

  useEffect(() => {
    if (!video || !enabled) return;
    const cancel = () => {
      const current = drag.current;
      if (!current) return;
      drag.current = null;
      skipClick.current = true;
      setPreview(null);
      if (current.resume) void video.play()?.catch(() => {});
    };
    // Capture before the page's Escape shortcut, which would discard the draft and its attachments.
    const onEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || !drag.current) return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", onEscape, true);
    window.addEventListener("blur", cancel);
    const box = video.parentElement;
    box?.addEventListener("lostpointercapture", cancel);
    box?.addEventListener("pointercancel", cancel);
    return () => {
      window.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("blur", cancel);
      box?.removeEventListener("lostpointercapture", cancel);
      box?.removeEventListener("pointercancel", cancel);
      drag.current = null;
      setPreview(null);
      setCursor(null);
    };
  }, [enabled, video]);

  const handlers = {
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      skipClick.current = false;
      setCursor(null);
      if (!enabled || !video || e.pointerType !== "mouse" || e.button !== 0 || e.ctrlKey) return;
      const box = e.currentTarget.getBoundingClientRect();
      const start = pointOnFrame(e, frame, false, box);
      if (!start) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      drag.current = { id: e.pointerId, start, resume: !video.paused, box };
      video.pause();
    },
    onPointerMove(e: PointerEvent<HTMLDivElement>) {
      const current = drag.current;
      if (!current || current.id !== e.pointerId || !frame) return;
      const end = pointOnFrame(e, frame, true, current.box);
      if (end) setPreview(rectangle(current.start, end, frame));
    },
    onPointerUp(e: PointerEvent<HTMLDivElement>) {
      const current = drag.current;
      if (!current || current.id !== e.pointerId) return;
      drag.current = null;
      setPreview(null);
      const end = pointOnFrame(e, frame, true, current.box);
      const area = frame && end && rectangle(current.start, end, frame);
      if (!area) return;
      skipClick.current = true;
      select(area);
    },
    onClick(e: MouseEvent<HTMLDivElement>) {
      if (!skipClick.current) select(pointOnFrame(e, frame));
      skipClick.current = false;
    },
    onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
      if (e.altKey || e.ctrlKey || e.metaKey || drag.current) return;
      if (e.key === "Enter" || e.key === " ") {
        select(cursor);
        setCursor(null);
      } else if (enabled && frame && e.key.startsWith("Arrow")) {
        video?.pause();
        setCursor(arrow(cursor ?? { x: 0.5, y: 0.5 }, e));
      } else if (cursor && e.key === "Escape") setCursor(null);
      else return;
      e.preventDefault();
      e.stopPropagation();
    },
    onBlur: () => setCursor(null),
  };
  return { handlers, cursor, preview: cursor ?? preview };
}

/** Both markers use the same origin so the centre stays put as the player is resized. */
export function FrameMark({ frame, spot, draft }: { frame: FrameBox; spot: FrameSpot; draft?: boolean }) {
  const { x, y, areaWidth, areaHeight } = spot;
  if (x == null || y == null) return null;
  // Keep the marker inside the picture between a layout change and the next ResizeObserver callback.
  if (!frame.boxWidth || !frame.boxHeight) return null;
  const horizontal = (px: number) => `${(100 * px) / frame.boxWidth}%`;
  const vertical = (px: number) => `${(100 * px) / frame.boxHeight}%`;
  const left = horizontal(frame.left + x * frame.width);
  const top = vertical(frame.top + y * frame.height);
  if (!areaWidth || !areaHeight) {
    return <span className="vr-ring" data-draft={draft} aria-hidden="true" style={{ left, top }} />;
  }
  return (
    <span
      className="vr-area"
      data-draft={draft}
      aria-hidden="true"
      style={{ left, top, width: horizontal(areaWidth * frame.width), height: vertical(areaHeight * frame.height) }}
    />
  );
}
