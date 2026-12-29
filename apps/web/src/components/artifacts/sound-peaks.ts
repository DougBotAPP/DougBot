import { type RefObject, useEffect, useState } from "react";

/*
 * A sound file's loudness over time, for its wave: the file is read once, as it comes near the screen, and decoded in
 * the browser at a low rate (a wave needs no more, and an hour in full quality would take hundreds of MB). A long file,
 * one this browser can't decode or a store that refuses the read keeps the wave's line of dots: it plays all the same.
 */

/** Past this a file is not downloaded only to draw it. */
const MAX_BYTES = 12 * 1024 * 1024;
const RATE = 8000;
/** More than the widest wave has bars. */
const POINTS = 400;
const KEPT = 40;

const kept = new Map<string, Promise<number[] | null>>();

/** Loudness in `points` steps, the loudest at 1: the average, not the peak, which a mastered song keeps at the top. */
export function loudness(channels: readonly Float32Array[], points = POINTS): number[] {
  const length = channels[0]?.length ?? 0;
  const n = Math.min(points, length);
  const levels = Array.from({ length: n }, (_, i) => {
    const from = Math.floor((i * length) / n);
    const to = Math.floor(((i + 1) * length) / n);
    let sum = 0;
    for (const data of channels) for (let j = from; j < to; j += 1) sum += (data[j] ?? 0) ** 2;
    return Math.sqrt(sum / ((to - from) * channels.length));
  });
  const top = levels.reduce((max, level) => Math.max(max, level), 0);
  return top > 0 ? levels.map((level) => level / top) : levels.map(() => 0);
}

async function read(src: string): Promise<number[] | null> {
  const res = await fetch(src, { credentials: "same-origin" });
  if (!res.ok) return null;
  const sound = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await res.arrayBuffer());
  return loudness(Array.from({ length: sound.numberOfChannels }, (_, i) => sound.getChannelData(i)));
}

function peaksOf(src: string) {
  const known = kept.get(src);
  if (known) return known;
  const mine = read(src).catch(() => null);
  kept.set(src, mine);
  for (const old of kept.keys()) {
    if (kept.size <= KEPT) break;
    kept.delete(old);
  }
  return mine;
}

/** The wave of the sound at `src` (`size` bytes) once `box` is near the screen; null until then, or for good. */
export function useSoundPeaks(src: string, size: number, box: RefObject<HTMLElement | null>): number[] | null {
  const [found, setFound] = useState<{ src: string; peaks: number[] | null } | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || size > MAX_BYTES || typeof OfflineAudioContext === "undefined") return;
    let gone = false;
    const load = () => void peaksOf(src).then((peaks) => !gone && setFound({ src, peaks }));
    const near = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        near.disconnect();
        load();
      },
      { rootMargin: "200px" },
    );
    near.observe(el);
    return () => {
      gone = true;
      near.disconnect();
    };
  }, [src, size, box]);
  return found?.src === src ? found.peaks : null;
}
