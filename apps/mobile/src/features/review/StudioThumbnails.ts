import type { VideoPlayer, VideoThumbnail } from "expo-video";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Platform } from "react-native";

export const StudioPlayer = createContext<VideoPlayer | null>(null);

/** Only decode the visible strip. The player owns the authenticated asset and never moves its playhead. */
export function useStudioThumbnails(times: number[]) {
  const player = useContext(StudioPlayer);
  const [cache, setCache] = useState<Map<number, VideoThumbnail>>(() => new Map());
  const requests = useRef<Promise<void>>(Promise.resolve());
  const missing = times.filter((t) => !cache.has(t)).join(",");
  useEffect(() => {
    if (!player || Platform.OS === "web" || !missing) return;
    let stale = false;
    const timer = setTimeout(() => {
      requests.current = requests.current
        .then(async () => {
          if (stale) return;
          const frames = await player.generateThumbnailsAsync(missing.split(",").map(Number), {
            maxWidth: 270,
            maxHeight: 170,
          });
          if (stale || !frames.length) return;
          setCache((prev) => {
            const next = new Map(prev);
            for (const frame of frames) next.set(Math.round(frame.requestedTime * 1000) / 1000, frame);
            // Keep visible frames and a few neighbours even when returning to the start of a long movie.
            const visible = new Set(times);
            for (const key of next.keys()) {
              if (next.size <= 24) break;
              if (!visible.has(key)) next.delete(key);
            }
            return next;
          });
        })
        .catch(() => {
          /* The time and status still work if the asset cannot be decoded. */
        });
    }, 120);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [missing, player, times]);
  return cache;
}
