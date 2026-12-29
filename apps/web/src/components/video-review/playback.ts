import type { ReviewWords, VideoReviewNote } from "@dougbot/client";
import { useCommentSteps } from "@dougbot/client/lib/review-comments";
import { type PointerEvent, type RefObject, useCallback, useEffect } from "react";

/**
 * Where this person stopped watching a version, kept in this browser (a convenience: nothing anyone else sees): the
 * piece opens there again and the timeline's lime shows how far they got, as the mock's. Milliseconds, per version.
 */
const watchedKey = (reviewId: string, version: number) => `agentes.review.watched.${reviewId}.${version}`;
export function watchedAt(reviewId: string, version: number): number {
  try {
    const ms = Number(localStorage.getItem(watchedKey(reviewId, version)));
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  } catch {
    return 0;
  }
}
export function keepWatched(reviewId: string, version: number, ms: number) {
  try {
    if (ms > 0) localStorage.setItem(watchedKey(reviewId, version), String(Math.round(ms)));
    else localStorage.removeItem(watchedKey(reviewId, version));
  } catch {
    // No storage here (a private window): the piece opens at its start, as before.
  }
}

/** Both players persist the exact cut they are leaving, even when switching tabs while paused. */
export function usePlaybackPosition(reviewId: string, videoEl: HTMLVideoElement | null) {
  useEffect(() => {
    if (!videoEl) return;
    const remember = () => {
      if (videoEl.readyState > 0)
        keepWatched(reviewId, Number(videoEl.dataset.version), videoEl.ended ? 0 : videoEl.currentTime * 1000);
    };
    window.addEventListener("pagehide", remember);
    return () => {
      window.removeEventListener("pagehide", remember);
      remember();
    };
  }, [reviewId, videoEl]);
}

type Player = RefObject<HTMLVideoElement | null>;

/** The clocks follow video time (timeupdate alone is too coarse for a frame counter). */
export function useVideoClock(
  video: Player,
  playing: boolean,
  update: (ms: number) => void,
  loop?: { startMs: number; endMs: number } | null,
) {
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      const v = video.current;
      if (!v) return;
      if (loop && v.currentTime * 1000 >= loop.endMs) v.currentTime = loop.startMs / 1000;
      update(Math.round(v.currentTime * 1000));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, video, update, loop]);
}

export function useVideoComments(
  video: Player,
  notes: VideoReviewNote[],
  version: number,
  ms: number,
  seek: (ms: number) => void,
  w: ReviewWords,
) {
  const jump = useCallback(
    (at: number) => {
      video.current?.pause();
      seek(at);
    },
    [video, seek],
  );
  return useCommentSteps(notes, version, ms, jump, w);
}

export const percentOf = (ms: number, duration: number) =>
  `${duration > 0 ? Math.min(100, Math.max(0, (ms / duration) * 100)) : 0}%`;

/** Drag the playhead with pointer capture. The sliders have different keyboard steps. */
export function scrubEvents(duration: number, seek: (ms: number) => void) {
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    seek(box.width ? Math.round(Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) * duration) : 0);
  };
  return {
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      e.currentTarget.setPointerCapture?.(e.pointerId);
      move(e);
    },
    onPointerMove(e: PointerEvent<HTMLDivElement>) {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) move(e);
    },
  };
}

/** The clock changes the highlight, not the content. Reuse inactive elements across seeks.
 * A selected note takes precedence over nearby notes even outside the current scene. */
export function noteRows<T>(notes: VideoReviewNote[], row: (note: VideoReviewNote, active: boolean) => T) {
  const positions = new Map<VideoReviewNote, number>();
  const base = notes.map((note, i) => {
    positions.set(note, i);
    return row(note, false);
  });
  return (selected?: VideoReviewNote, near: VideoReviewNote[] = []) => {
    if (!selected && !near.length) return base;
    const rows = base.slice();
    for (const note of selected ? [selected] : near) {
      const i = positions.get(note);
      if (i !== undefined) rows[i] = row(note, true);
    }
    return rows;
  };
}
