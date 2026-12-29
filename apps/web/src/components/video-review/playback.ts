import { useEffect } from "react";

/**
 * Where this person stopped watching a version, kept in this browser (a convenience: nothing anyone else sees): the
 * piece opens there again and the timeline's lime shows how far they got, as the mock's. Seconds, per version.
 */
const watchedKey = (reviewId: string, version: number) => `agentes.review.watched.${reviewId}.${version}`;
const MAX_CACHED_WATCHED = 64;
const watchedCache = new Map<string, { raw: string | null; ms: number }>();
let storageListenerInstalled = false;

function ensureStorageInvalidation() {
  if (storageListenerInstalled || typeof window === "undefined") return;
  storageListenerInstalled = true;
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === null) watchedCache.clear();
    else watchedCache.delete(event.key);
  });
}

function setWatchedCache(key: string, raw: string | null, ms: number) {
  if (!watchedCache.has(key) && watchedCache.size >= MAX_CACHED_WATCHED) {
    const oldest = watchedCache.keys().next().value;
    if (oldest !== undefined) watchedCache.delete(oldest);
  }
  watchedCache.set(key, { raw, ms });
}

export function watchedAt(reviewId: string, version: number): number {
  ensureStorageInvalidation();
  const key = watchedKey(reviewId, version);
  try {
    if (localStorage.length === 0) {
      watchedCache.clear();
      return 0;
    }
    const raw = localStorage.getItem(key);
    const cached = watchedCache.get(key);
    if (cached && cached.raw === raw) return cached.ms;
    const ms = Number(raw);
    const parsed = Number.isFinite(ms) && ms > 0 ? ms : 0;
    setWatchedCache(key, raw, parsed);
    return parsed;
  } catch {
    return 0;
  }
}

export function keepWatched(reviewId: string, version: number, ms: number) {
  ensureStorageInvalidation();
  const key = watchedKey(reviewId, version);
  const rounded = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
  const nextRaw = rounded > 0 ? String(rounded) : null;
  try {
    const currentRaw = localStorage.length === 0 ? null : localStorage.getItem(key);
    if (currentRaw === nextRaw) {
      setWatchedCache(key, nextRaw, rounded);
      return;
    }
    if (nextRaw !== null) localStorage.setItem(key, nextRaw);
    else localStorage.removeItem(key);
    setWatchedCache(key, nextRaw, rounded);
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
