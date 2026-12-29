/**
 * Where each sound file stopped, its length and its speed, outside React: a row the list recycles comes back at the
 * same place, and the conversation's player and the file screen's are the same one. Pure: `audio.ts` plays.
 */
export interface AudioPlace {
  /** Where it is, 0 to 1. */
  at: number;
  /** Its length in seconds; 0 until known. */
  total: number;
  speed: number;
  ended: boolean;
}

export interface CachedAudioSource {
  uri: string;
  headers: Record<string, string>;
}

const START: AudioPlace = Object.freeze({ at: 0, total: 0, speed: 1, ended: false });
/** The clock shows seconds: a move smaller than this redraws nothing. */
const STEP_S = 0.25;
/** Upper bound for remembered audio positions and zero-duration probe markers. */
export const MAX_PLACES = 200;
/** Matches `LINK_STALE_MS` in `source.ts` (server signed URLs live 5 minutes). */
export const AUDIO_SOURCE_TTL_MS = 4 * 60 * 1000;
/** Upper bound for cached signed audio links. */
export const MAX_AUDIO_SOURCES = 64;

const places = new Map<string, AudioPlace>();
/** What the rows draw: `places` as of the last redraw. */
const drawn = new Map<string, AudioPlace>();
const listeners = new Set<() => void>();
const idListeners = new Map<string, Set<() => void>>();
/** Files whose duration probe returned 0, so list recycles skip repeating the probe. */
const probedZero = new Set<string>();
const sources = new Map<string, { source: CachedAudioSource; expiresAt: number }>();
const inFlightSources = new Map<string, Promise<CachedAudioSource>>();

let playingReader: () => string | null = () => null;

/** Registers a reader for the currently playing audio id so LRU eviction never drops it. */
export function setAudioPlayingReader(reader: () => string | null): void {
  playingReader = reader;
}

function setLru<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
}

function evictPlacesOverflow(): void {
  if (places.size <= MAX_PLACES && drawn.size <= MAX_PLACES) return;
  const activeId = playingReader();
  if (places.size > MAX_PLACES) {
    for (const key of places.keys()) {
      if (places.size <= MAX_PLACES) break;
      if (key === activeId || idListeners.has(key)) continue;
      places.delete(key);
      drawn.delete(key);
    }
  }
  if (drawn.size > MAX_PLACES) {
    for (const key of drawn.keys()) {
      if (drawn.size <= MAX_PLACES) break;
      if (key === activeId || idListeners.has(key)) continue;
      drawn.delete(key);
    }
  }
}

export const subscribeAudio = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Subscribes to redraws for one sound file id only. */
export function subscribeAudioId(id: string, listener: () => void): () => void {
  let bucket = idListeners.get(id);
  if (!bucket) {
    bucket = new Set();
    idListeners.set(id, bucket);
  }
  bucket.add(listener);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0 && idListeners.get(id) === bucket) {
      idListeners.delete(id);
    }
  };
}

/** What a row draws. */
export const drawnAudio = (id: string): AudioPlace => drawn.get(id) ?? START;
/** Where it is exactly, to go on from. */
export const audioPlace = (id: string): AudioPlace => places.get(id) ?? START;

export function moveAudio(id: string, change: Partial<AudioPlace>) {
  const next = { ...audioPlace(id), ...change };
  setLru(places, id, next);
  if (next.total > 0) probedZero.delete(id);
  const now = drawn.get(id);
  const still =
    now &&
    now.total === next.total &&
    now.speed === next.speed &&
    now.ended === next.ended &&
    Math.abs(next.at - now.at) * next.total < STEP_S;
  if (still) {
    evictPlacesOverflow();
    return;
  }
  setLru(drawn, id, next);
  evictPlacesOverflow();
  const scoped = idListeners.get(id);
  if (scoped) {
    for (const listener of scoped) listener();
  }
  for (const listener of listeners) listener();
}

export const isAudioProbedZero = (id: string): boolean => probedZero.has(id);

export function markAudioProbedZero(id: string): void {
  if (probedZero.has(id)) probedZero.delete(id);
  probedZero.add(id);
  if (probedZero.size > MAX_PLACES) {
    const oldest = probedZero.values().next().value;
    if (oldest !== undefined) probedZero.delete(oldest);
  }
}

export function clearAudioProbedZero(id?: string): void {
  if (id === undefined) probedZero.clear();
  else probedZero.delete(id);
}

export const audioSourceKey = (orgId: string, fileId: string, version?: number): string =>
  `${orgId}/${fileId}/${version ?? "latest"}`;

export function cachedAudioSource(key: string, now = Date.now()): CachedAudioSource | null {
  const entry = sources.get(key);
  if (!entry) return null;
  if (now >= entry.expiresAt) {
    sources.delete(key);
    return null;
  }
  setLru(sources, key, entry);
  return entry.source;
}

export function cacheAudioSource(
  key: string,
  source: CachedAudioSource,
  now = Date.now(),
  ttlMs = AUDIO_SOURCE_TTL_MS,
): void {
  setLru(sources, key, { source, expiresAt: now + ttlMs });
  if (sources.size > MAX_AUDIO_SOURCES) {
    const oldest = sources.keys().next().value;
    if (oldest !== undefined) sources.delete(oldest);
  }
}

export function dropAudioSource(key: string): void {
  sources.delete(key);
}

/** Returns a fresh cached signed source, coalesces concurrent fetches, and caches successful results. */
export function resolveAudioSource(
  key: string,
  fetcher: () => Promise<CachedAudioSource>,
  now = Date.now(),
): Promise<CachedAudioSource> {
  const hit = cachedAudioSource(key, now);
  if (hit) return Promise.resolve(hit);
  const pending = inFlightSources.get(key);
  if (pending) return pending;
  const promise = fetcher()
    .then((source) => {
      cacheAudioSource(key, source);
      return source;
    })
    .finally(() => {
      if (inFlightSources.get(key) === promise) inFlightSources.delete(key);
    });
  inFlightSources.set(key, promise);
  return promise;
}

export function resetAudioPlaceForTest(): void {
  places.clear();
  drawn.clear();
  probedZero.clear();
  sources.clear();
  inFlightSources.clear();
}
