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
const MAX_KEPT = 128;
const MAX_CONCURRENT = 2;

interface PeakJob {
  src: string;
  controller: AbortController;
  waiters: Set<(peaks: number[] | null) => void>;
  started: boolean;
  settled: boolean;
}

const kept = new Map<string, number[]>();
const inFlight = new Map<string, PeakJob>();
const queue: PeakJob[] = [];
let active = 0;

let sharedObserver: IntersectionObserver | null = null;
let sharedObserverCtor: typeof IntersectionObserver | null = null;
const nearCallbacks = new WeakMap<Element, () => void>();

/** Loudness in `points` steps, the loudest at 1: the average, not the peak, which a mastered song keeps at the top. */
export function loudness(channels: readonly Float32Array[], points = POINTS): number[] {
  const channelCount = channels.length;
  const length = channels[0]?.length ?? 0;
  const n = Math.min(points, length);
  if (n <= 0 || channelCount === 0) return [];
  const levels = new Array<number>(n);
  let top = 0;
  for (let i = 0; i < n; i += 1) {
    const from = Math.floor((i * length) / n);
    const to = Math.floor(((i + 1) * length) / n);
    let sum = 0;
    for (let c = 0; c < channelCount; c += 1) {
      const data = channels[c];
      if (!data) continue;
      const end = to < data.length ? to : data.length;
      for (let j = from; j < end; j += 1) {
        const s = data[j] as number;
        sum += s * s;
      }
    }
    const level = Math.sqrt(sum / ((to - from) * channelCount));
    levels[i] = level;
    if (level > top) top = level;
  }
  if (top > 0) {
    for (let i = 0; i < n; i += 1) levels[i] = (levels[i] as number) / top;
  } else {
    levels.fill(0);
  }
  return levels;
}

function touchKept(src: string): number[] | undefined {
  const hit = kept.get(src);
  if (!hit) return undefined;
  kept.delete(src);
  kept.set(src, hit);
  return hit;
}

function rememberKept(src: string, peaks: number[]) {
  kept.delete(src);
  kept.set(src, peaks);
  for (const old of kept.keys()) {
    if (kept.size <= MAX_KEPT) break;
    kept.delete(old);
  }
}

async function read(src: string, signal: AbortSignal): Promise<number[] | null> {
  if (signal.aborted) return null;
  const res = await fetch(src, { credentials: "same-origin", signal });
  if (!res.ok || signal.aborted) return null;
  const buf = await res.arrayBuffer();
  if (signal.aborted) return null;
  const sound = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(buf);
  if (signal.aborted) return null;
  const channels = new Array<Float32Array>(sound.numberOfChannels);
  for (let i = 0; i < sound.numberOfChannels; i += 1) channels[i] = sound.getChannelData(i);
  return loudness(channels);
}

function drain() {
  while (active < MAX_CONCURRENT && queue.length > 0) {
    const job = queue.shift();
    if (!job || job.settled || job.waiters.size === 0 || job.controller.signal.aborted) continue;
    job.started = true;
    active += 1;
    void runJob(job);
  }
}

async function runJob(job: PeakJob) {
  let peaks: number[] | null = null;
  try {
    peaks = await read(job.src, job.controller.signal);
  } catch {
    peaks = null;
  } finally {
    job.settled = true;
    if (inFlight.get(job.src) === job) inFlight.delete(job.src);
    if (peaks !== null && !job.controller.signal.aborted) rememberKept(job.src, peaks);
    const waiters = [...job.waiters];
    job.waiters.clear();
    active -= 1;
    drain();
    for (const notify of waiters) notify(peaks);
  }
}

function subscribePeaks(src: string, onResult: (peaks: number[] | null) => void): () => void {
  const cached = touchKept(src);
  if (cached) {
    onResult(cached);
    return () => {};
  }
  let job = inFlight.get(src);
  if (!job) {
    job = {
      src,
      controller: new AbortController(),
      waiters: new Set(),
      started: false,
      settled: false,
    };
    inFlight.set(src, job);
    queue.push(job);
  }
  job.waiters.add(onResult);
  drain();

  const current = job;
  return () => {
    current.waiters.delete(onResult);
    if (current.waiters.size > 0 || current.settled) return;
    current.settled = true;
    if (inFlight.get(src) === current) inFlight.delete(src);
    if (!current.started) {
      const idx = queue.indexOf(current);
      if (idx >= 0) queue.splice(idx, 1);
    }
    current.controller.abort();
  };
}

function getSharedObserver(): IntersectionObserver | null {
  const IO = typeof IntersectionObserver === "function" ? IntersectionObserver : null;
  if (!IO) return null;
  if (!sharedObserver || sharedObserverCtor !== IO) {
    sharedObserver?.disconnect();
    sharedObserverCtor = IO;
    const observer = new IO(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const cb = nearCallbacks.get(entry.target);
          if (!cb) continue;
          nearCallbacks.delete(entry.target);
          observer.unobserve(entry.target);
          cb();
        }
      },
      { rootMargin: "200px" },
    );
    sharedObserver = observer;
  }
  return sharedObserver;
}

function observeNear(el: Element, onNear: () => void): () => void {
  const observer = getSharedObserver();
  if (!observer) {
    onNear();
    return () => {};
  }
  nearCallbacks.set(el, onNear);
  observer.observe(el);
  return () => {
    if (nearCallbacks.get(el) === onNear) {
      nearCallbacks.delete(el);
      observer.unobserve(el);
    }
  };
}

/** The wave of the sound at `src` (`size` bytes) once `box` is near the screen; null until then, or on failure. */
export function useSoundPeaks(src: string, size: number, box: RefObject<HTMLElement | null>): number[] | null {
  const [found, setFound] = useState<{ src: string; peaks: number[] | null } | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || size > MAX_BYTES || typeof OfflineAudioContext === "undefined") return;
    const cached = touchKept(src);
    if (cached) {
      setFound({ src, peaks: cached });
      return;
    }
    let gone = false;
    let cancelLoad: (() => void) | null = null;
    const start = () => {
      if (gone) return;
      cancelLoad = subscribePeaks(src, (peaks) => {
        if (!gone) setFound({ src, peaks });
      });
    };
    const unobserve = observeNear(el, start);
    return () => {
      gone = true;
      unobserve();
      cancelLoad?.();
    };
  }, [src, size, box]);
  return found?.src === src ? found.peaks : null;
}
