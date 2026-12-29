import type { VideoPlayer, VideoThumbnail } from "expo-video";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Platform } from "react-native";

export const StudioPlayer = createContext<VideoPlayer | null>(null);

const MAX_CACHED_THUMBNAILS = 24;

type ReleasableThumbnail = Pick<VideoThumbnail, "requestedTime"> & { release?: () => void };

export function releaseThumbnail(thumb: ReleasableThumbnail | undefined) {
  try {
    thumb?.release?.();
  } catch {
    /* Already released or detached native ref. */
  }
}

export function releaseThumbnailMap<T extends ReleasableThumbnail>(map: Map<number, T>) {
  for (const thumb of map.values()) releaseThumbnail(thumb);
  map.clear();
}

export function mergeThumbnails<T extends ReleasableThumbnail>(
  prev: Map<number, T>,
  frames: readonly T[],
  visibleTimes: readonly number[],
  maxSize = MAX_CACHED_THUMBNAILS,
): { next: Map<number, T>; evicted: T[] } {
  const next = new Map(prev);
  const evicted: T[] = [];
  for (const frame of frames) {
    const key = Math.round(frame.requestedTime * 1000) / 1000;
    const replaced = next.get(key);
    if (replaced && replaced !== frame) evicted.push(replaced);
    next.set(key, frame);
  }
  // Keep visible frames and a few neighbours even when returning to the start of a long movie.
  if (next.size > maxSize) {
    const visible = new Set(visibleTimes);
    for (const [key, thumb] of next) {
      if (next.size <= maxSize) break;
      if (!visible.has(key)) {
        next.delete(key);
        evicted.push(thumb);
      }
    }
  }
  return { next, evicted };
}

/** Only decode the visible strip. The player owns the authenticated asset and never moves its playhead. */
export function useStudioThumbnails(times: number[]) {
  const player = useContext(StudioPlayer);
  const [cache, setCache] = useState<Map<number, VideoThumbnail>>(() => new Map());
  const cacheRef = useRef<Map<number, VideoThumbnail>>(new Map());
  const failedRef = useRef<Set<number>>(new Set());
  const timesRef = useRef(times);
  timesRef.current = times;
  const requests = useRef<Promise<void>>(Promise.resolve());

  // Release native thumbnail bitmaps whenever the underlying player changes (e.g. HD/light swap) or unmounts.
  useEffect(() => {
    void player;
    const previous = cacheRef.current;
    if (previous.size > 0) {
      cacheRef.current = new Map();
      releaseThumbnailMap(previous);
    }
    failedRef.current.clear();
    setCache((prev) => (prev.size > 0 ? new Map() : prev));
    return () => {
      const staleCache = cacheRef.current;
      cacheRef.current = new Map();
      releaseThumbnailMap(staleCache);
      failedRef.current.clear();
    };
  }, [player]);

  const missing = times.filter((t) => !cache.has(t) && !failedRef.current.has(t)).join(",");
  useEffect(() => {
    if (!player || Platform.OS === "web" || !missing) return;
    let stale = false;
    const requested = [...new Set(missing.split(",").map(Number))];
    const timer = setTimeout(() => {
      requests.current = requests.current
        .then(async () => {
          if (stale) return;
          const frames = await player.generateThumbnailsAsync(requested, {
            maxWidth: 270,
            maxHeight: 170,
          });
          if (stale) {
            for (const frame of frames) releaseThumbnail(frame);
            return;
          }
          const returned = new Set(frames.map((frame) => Math.round(frame.requestedTime * 1000) / 1000));
          for (const t of requested) {
            if (!returned.has(Math.round(t * 1000) / 1000)) failedRef.current.add(t);
          }
          if (!frames.length) return;
          const { next, evicted } = mergeThumbnails(cacheRef.current, frames, timesRef.current);
          cacheRef.current = next;
          setCache(next);
          for (const thumb of evicted) releaseThumbnail(thumb);
        })
        .catch(() => {
          if (!stale) for (const t of requested) failedRef.current.add(t);
          /* The time and status still work if the asset cannot be decoded. */
        });
    }, 120);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [missing, player]);
  return cache;
}
