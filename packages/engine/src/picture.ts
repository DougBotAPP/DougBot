import { imageSize } from "./image-size";

/**
 * Light copies of a picture for the apps. A conversation's tile is drawn at about 200 px, so loading the original (a
 * 4 MB PNG for a 200 px square) made every conversation with pictures slow. The server makes a resized copy (JPEG for
 * opaque JPEG photos — ~8x faster than libwebp at 2048 px — and WebP for PNG/WebP to preserve alpha and screen-capture
 * compression), kept in memory and beside the blob, and the browser keeps it for good since a file's version never
 * changes. The original stays the download.
 */

/**
 * `thumb`: a list's 52-point square at 3x (a decision row): the long side at 312, so the short side keeps 156 for any
 * picture up to 2:1, the app crops it square. `tile`: a conversation's or the Drive's cover. `view`: the viewer, sharp
 * on a large screen and still light.
 */
export type PictureSize = "thumb" | "tile" | "view";

const SIZES: Record<PictureSize, { edge: number; quality: number; jpegQuality: number; passthroughBytes: number }> = {
  thumb: { edge: 312, quality: 70, jpegQuality: 74, passthroughBytes: 40 * 1024 },
  tile: { edge: 640, quality: 60, jpegQuality: 75, passthroughBytes: 120 * 1024 },
  view: { edge: 2048, quality: 80, jpegQuality: 82, passthroughBytes: 450 * 1024 },
};

/** Types we redraw. A GIF keeps its own bytes (a smaller still copy would stop its animation). */
const REDRAWN = new Set(["image/png", "image/jpeg", "image/webp"]);

const base = (contentType: string) => contentType.split(";")[0]?.trim().toLowerCase() ?? "";
export const picturesRedraw = (contentType: string) => REDRAWN.has(base(contentType));

/** The pictures served inline at all: raster types an <img> draws (SVG never: it is a document). */
export const isRasterPicture = (contentType: string) =>
  REDRAWN.has(base(contentType)) || base(contentType) === "image/gif";

/** A copy's long side and quality (also for tests). */
export const pictureSize = (size: PictureSize) => ({ edge: SIZES[size].edge, quality: SIZES[size].quality });

/** The copies made recently, by key, up to `CACHE_BYTES` in all (least recently read leaves first). */
const CACHE_BYTES = 64 * 1024 * 1024;
export type Picture = { body: Uint8Array; contentType: string };
const cache = new Map<string, Picture>();
let cached = 0;

export function rememberPicture(key: string, picture: Picture) {
  if (picture.body.length > CACHE_BYTES / 8) return;
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cached -= existing.body.length;
  }
  cache.set(key, picture);
  cached += picture.body.length;
  for (const [k, v] of cache) {
    if (cached <= CACHE_BYTES) break;
    cache.delete(k);
    cached -= v.body.length;
  }
}

/** A copy already made (it moves to the end: read recently). */
export function cachedPicture(key: string): Picture | null {
  const hit = cache.get(key);
  if (!hit) return null;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

/** Copies being made or loaded, so ten tiles asking at once do the work once. */
const making = new Map<string, Promise<Picture | null>>();

/** Encodes `original` into a light copy for `size` without touching the cache. */
async function encodePicture(original: Picture, size: PictureSize): Promise<Picture | null> {
  const { edge, quality, jpegQuality, passthroughBytes } = SIZES[size];
  const srcType = base(original.contentType);
  // Already-compressed JPEG/WebP that fits within `edge` and is already light: no decode/re-encode needed.
  if ((srcType === "image/jpeg" || srcType === "image/webp") && original.body.length <= passthroughBytes) {
    const dims = imageSize(original.body);
    if (dims && dims.width <= edge && dims.height <= edge) return original;
  }
  try {
    // 50 MP at most: a small file claiming a huge canvas is refused before any pixel is held.
    const resized = new Bun.Image(original.body, { maxPixels: 50_000_000 }).resize(edge, edge, {
      fit: "inside",
      withoutEnlargement: true,
    });
    // Opaque JPEG photos re-encode ~8x faster as JPEG than libwebp (21 ms vs 185 ms at 2048 px) at similar size;
    // PNG and WebP stay WebP to preserve alpha transparency and screenshot compression.
    const isJpeg = srcType === "image/jpeg";
    const bytes = isJpeg
      ? await resized.jpeg({ quality: jpegQuality }).bytes()
      : await resized.webp({ quality }).bytes();
    const outType = isJpeg ? "image/jpeg" : "image/webp";
    // A copy no lighter than the original (a small, well compressed one) is not worth it.
    return bytes.length < original.body.length ? { body: bytes, contentType: outType } : original;
  } catch {
    return null;
  }
}

/**
 * The picture as a light copy of at most `size`'s long side (never larger than the original; the original itself when
 * the copy would weigh more), or null when it can't be read (the caller sends the original). `key` names version and
 * size.
 */
export function makePicture(key: string, original: Picture, size: PictureSize): Promise<Picture | null> {
  const hit = cachedPicture(key);
  if (hit) return Promise.resolve(hit);
  const pending = making.get(key);
  if (pending) return pending;
  const job = (async () => {
    try {
      const out = await encodePicture(original, size);
      if (out) rememberPicture(key, out);
      return out;
    } finally {
      making.delete(key);
    }
  })();
  making.set(key, job);
  return job;
}

/**
 * Coalesces concurrent cold reads for `key`: checks RAM cache, shares an in-flight load/encode, and caches the result.
 * Used by `artifactPicture` / `artifactThumbnail` so ten simultaneous requests hit the blob store and encoder once.
 */
export function loadOrMakePicture(key: string, load: () => Promise<Picture | null>): Promise<Picture | null> {
  const hit = cachedPicture(key);
  if (hit) return Promise.resolve(hit);
  const pending = making.get(key);
  if (pending) return pending;
  const job = (async () => {
    try {
      const out = await load();
      if (out) rememberPicture(key, out);
      return out;
    } finally {
      making.delete(key);
    }
  })();
  making.set(key, job);
  return job;
}

/** Encodes `original` for `size` (for `loadOrMakePicture` callers that also persist the sidecar). */
export const renderPicture = encodePicture;

const WARM_CONCURRENCY = 2;
const WARM_MAX_PENDING = 16;
const warmQueue: { key: string; run: () => Promise<void> }[] = [];
const warming = new Set<string>();
const warmQueued = new Set<string>();
const warmTimers = new Set<ReturnType<typeof setTimeout>>();
let warmActive = 0;

function pumpWarmQueue() {
  while (warmActive < WARM_CONCURRENCY && warmQueue.length > 0) {
    const task = warmQueue.shift();
    if (!task) break;
    warmQueued.delete(task.key);
    warmActive++;
    void task
      .run()
      .catch(() => undefined)
      .finally(() => {
        warmActive--;
        pumpWarmQueue();
      });
  }
}

/** Pending background pre-warm items (delayed timers + queued jobs), for tests and diagnostics. */
export function pendingPictureWarms() {
  return warming.size + warmQueue.length;
}

/**
 * Schedules a non-blocking background pre-warm of `size` after a photo upload so subsequent previews hit RAM or the
 * sidecar immediately without delaying the upload response or competing with the immediate message send.
 */
export function schedulePictureWarm(
  key: string,
  original: Picture,
  size: PictureSize,
  persist?: (picture: Picture) => Promise<void>,
) {
  if (
    cache.has(key) ||
    making.has(key) ||
    warming.has(key) ||
    warmQueued.has(key) ||
    warming.size + warmQueue.length >= WARM_MAX_PENDING
  ) {
    return;
  }
  warming.add(key);
  const timer = setTimeout(() => {
    warmTimers.delete(timer);
    warming.delete(key);
    if (
      cache.has(key) ||
      making.has(key) ||
      warmQueued.has(key) ||
      warming.size + warmQueue.length >= WARM_MAX_PENDING
    ) {
      return;
    }
    warmQueued.add(key);
    warmQueue.push({
      key,
      run: async () => {
        const out = await makePicture(key, original, size);
        if (out && out !== original && persist) await persist(out).catch(() => undefined);
      },
    });
    pumpWarmQueue();
  }, 80);
  warmTimers.add(timer);
  timer.unref?.();
}

/** Tests: forget every copy. */
export function forgetPictures() {
  cache.clear();
  cached = 0;
  for (const timer of warmTimers) clearTimeout(timer);
  warmTimers.clear();
  warming.clear();
  warmQueued.clear();
  warmQueue.length = 0;
}
