import { useEffect } from "react";

/**
 * Where this person stopped watching a version, kept in this browser (a convenience: nothing anyone else sees): the
 * piece opens there again and the timeline's lime shows how far they got, as the mock's. Seconds, per version.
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
