/**
 * Bitmaps of still avatars on Android (docs/adr/doug-0083-bot-alive.md).
 *
 * A still `BotVivoMobile` drawn by `SvgXml` is 20 to 40 native RNSVG views; a long list of them makes Android's
 * layout and draw passes slow. Drawn once with Skia into a PNG and shown by one `Image`, each avatar is a single
 * native view. The bitmap is keyed by what it shows (the bot, its state, pixel size and theme), never by the
 * component's own id, so every instance of the same bot shares one bitmap. The rasterizer is handed in by the
 * component that already loads Skia, so this module stays plain TypeScript the unit tests can import.
 */
import type { EstadoDoKit, KitFaceSpec } from "@dougbot/ui/brand/bot-kit";

/** At most this many bitmaps are kept; the least recently used goes first. */
export const MAX_AVATAR_BITMAP_CACHE = 128;

/** The largest bitmap side drawn, in pixels: a hero avatar at 3x still fits. */
export const MAX_AVATAR_BITMAP_PX = 512;

/** At most this many SVG body paths have their hash memoized in memory. */
const MAX_PATH_HASH_CACHE = 256;

const SVG_OPEN_TAG_RE = /<svg\b([^>]*)>/;
const SVG_DIM_ATTR_RE = /\s(?:width|height)=["'][^"']*["']/g;

export interface LruCache<K, V> {
  get(key: K): V | undefined;
  set(key: K, value: V): void;
  clear(): void;
  size(): number;
}

/** A Map-based LRU cache: a read moves the entry to the newest end, a write past the limit drops the oldest. */
export function createLruCache<K, V>(maxEntries: number): LruCache<K, V> {
  const limit = Number.isFinite(maxEntries) && maxEntries >= 1 ? Math.floor(maxEntries) : 1;
  const map = new Map<K, V>();
  let newestKey: K | undefined;
  let hasNewest = false;
  return {
    get(key) {
      const value = map.get(key);
      if (value === undefined) return undefined;
      if (!hasNewest || key !== newestKey) {
        map.delete(key);
        map.set(key, value);
        newestKey = key;
        hasNewest = true;
      }
      return value;
    },
    set(key, value) {
      if (hasNewest && key === newestKey) {
        map.set(key, value);
        return;
      }
      map.delete(key);
      map.set(key, value);
      newestKey = key;
      hasNewest = true;
      while (map.size > limit) {
        const oldest = map.keys().next();
        if (oldest.done) break;
        map.delete(oldest.value);
      }
    },
    clear() {
      map.clear();
      newestKey = undefined;
      hasNewest = false;
    },
    size() {
      return map.size;
    },
  };
}

/** The bitmap's side in pixels for an avatar of `size` points: a whole number from 1 to `MAX_AVATAR_BITMAP_PX`. */
export function avatarPixelSize(size: number, pixelRatio: number): number {
  const s = Number.isFinite(size) && size > 0 ? size : 0;
  const r = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
  const px = Math.round(s * r);
  if (!Number.isFinite(px) || px < 1) return 1;
  return Math.min(MAX_AVATAR_BITMAP_PX, px);
}

/** FNV-1a over a string, as 8 hex digits: a short stand-in for a long path in a key. */
function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

const pathHashCache = new Map<string, string>();

/** Memoizes FNV-1a hashes of long SVG body path strings in a bounded cache. */
function hashBodyPath(d: string): string {
  const hit = pathHashCache.get(d);
  if (hit !== undefined) return hit;
  const hashed = hashText(d);
  if (pathHashCache.size >= MAX_PATH_HASH_CACHE) {
    const oldest = pathHashCache.keys().next();
    if (!oldest.done) pathHashCache.delete(oldest.value);
  }
  pathHashCache.set(d, hashed);
  return hashed;
}

/** What a still avatar's bitmap shows, as a key. Leaves out the per-instance id on purpose. */
export function avatarBitmapKey(
  spec: KitFaceSpec,
  estado: EstadoDoKit,
  px: number,
  claro: boolean,
  chapado?: boolean,
): string {
  return `${spec.nome}|${spec.cor}|${spec.tipo}|${spec.olho}|${spec.acessorio ?? ""}|${hashBodyPath(spec.corpo.d)}|${estado}|${px}|${claro ? 1 : 0}|${chapado ? 1 : 0}`;
}

function isTagWordBoundary(code: number): boolean {
  // Matches `\b` after `<svg`: anything outside `[A-Za-z0-9_]`.
  return !((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95);
}

/**
 * Sets the root `<svg>`'s width and height to `px`: Skia draws an SVG at the size it says, not at the surface's,
 * so without them the avatar would sit small in a corner of the bitmap (the viewBox scales the drawing).
 */
export function withSvgDimensions(xml: string, px: number): string {
  const side = avatarPixelSize(px, 1);
  if (xml.startsWith("<svg")) {
    const closeIdx = xml.indexOf(">", 4);
    if (closeIdx >= 4 && (closeIdx === 4 || isTagWordBoundary(xml.charCodeAt(4)))) {
      const attrs = xml.slice(4, closeIdx);
      const rest = attrs.includes("width=") || attrs.includes("height=") ? attrs.replace(SVG_DIM_ATTR_RE, "") : attrs;
      return `<svg width="${side}" height="${side}"${rest}>${xml.slice(closeIdx + 1)}`;
    }
  }
  return xml.replace(SVG_OPEN_TAG_RE, (_whole, attrs: string) => {
    const rest = attrs.includes("width=") || attrs.includes("height=") ? attrs.replace(SVG_DIM_ATTR_RE, "") : attrs;
    return `<svg width="${side}" height="${side}"${rest}>`;
  });
}

/** Safe filename (`bot-v1-<hex>.png`) on the disk cache for an avatar key. */
export function avatarCacheFileName(cacheKey: string): string {
  return `bot-v1-${hashText(cacheKey)}${hashText(`${cacheKey}|v2`)}.png`;
}

/** Strips a `file://` URI prefix into a local filesystem path when backed by a cached PNG file. */
export function avatarLocalPath(uri: string | null | undefined): string | null {
  if (!uri) return null;
  if (uri.startsWith("file://")) return uri.slice(7);
  if (uri.startsWith("/")) return uri;
  return null;
}

/** Draws an SVG (already sized) into a square PNG of `px` pixels and returns its base64, or null. */
export type AvatarRasterizer = (xml: string, px: number) => string | null;

/** Draws an SVG (already sized) into a square PNG of `px` pixels and returns raw PNG bytes, or null. */
export type AvatarByteRasterizer = (xml: string, px: number) => Uint8Array | null;

export interface AvatarFileBackend {
  readUri: (fileName: string) => string | null;
  writePng: (fileName: string, pngBytes: Uint8Array) => string | null;
}

let rasterizer: AvatarRasterizer | null = null;
let byteRasterizer: AvatarByteRasterizer | null = null;
let fileBackend: AvatarFileBackend | null = null;
const bitmaps = createLruCache<string, string | null>(MAX_AVATAR_BITMAP_CACHE);
const sources = createLruCache<string, { uri: string }>(MAX_AVATAR_BITMAP_CACHE);

/** Hands in the Skia drawing (null takes it away). Called once by the component that loads Skia. */
export function setAvatarRasterizer(next: AvatarRasterizer | null): void {
  rasterizer = next;
  bitmaps.clear();
  sources.clear();
}

/** Hands in the Skia raw-PNG encoder (used with `AvatarFileBackend` to persist avatars across app launches). */
export function setAvatarByteRasterizer(next: AvatarByteRasterizer | null): void {
  byteRasterizer = next;
  bitmaps.clear();
  sources.clear();
}

/** Registers persistent disk storage (e.g. `Paths.cache/bot-avatars/`) so still avatars survive restarts. */
export function setAvatarFileBackend(next: AvatarFileBackend | null): void {
  fileBackend = next;
  bitmaps.clear();
  sources.clear();
}

/** Empties the bitmap cache (tests, a theme or memory change). */
export function clearAvatarBitmaps(): void {
  bitmaps.clear();
  sources.clear();
}

/** Checks memory LRU first, then disk PNG cache, warming the in-memory LRU on a disk hit without touching Skia. */
export function peekBotAvatarUri(cacheKey: string): string | null | undefined {
  const mem = bitmaps.get(cacheKey);
  if (mem !== undefined) return mem;
  const backend = fileBackend;
  if (!backend) return undefined;
  try {
    const diskUri = backend.readUri(avatarCacheFileName(cacheKey));
    if (diskUri) {
      bitmaps.set(cacheKey, diskUri);
      return diskUri;
    }
  } catch {
    // Disk misses fall through cleanly to Skia rasterization.
  }
  return undefined;
}

/** Alias kept for explicit disk-aware cache lookups. */
export const peekOrDiskBotAvatarUri = peekBotAvatarUri;

/** Returns a stable `{ uri }` object identity per data URI so recycled `<Image>` views avoid source churn. */
export function cachedAvatarSource(uri: string): { uri: string } {
  const hit = sources.get(uri);
  if (hit) return hit;
  const next = { uri };
  sources.set(uri, next);
  return next;
}

/** How many bitmaps (and remembered misses) are kept now. */
export function avatarBitmapCount(): number {
  return bitmaps.size();
}

/**
 * The avatar as a local file or `data:image/png;base64,…` address, drawn once per key; null when Skia isn't there
 * or can't draw it, and the caller then draws the SVG itself. A miss is remembered so a failing bot isn't drawn
 * on every render.
 */
export function rasterizeBotAvatarUri(cacheKey: string, xml: string, px: number): string | null {
  const mem = bitmaps.get(cacheKey);
  if (mem !== undefined) return mem;
  const backend = fileBackend;
  let fileName: string | null = null;
  if (backend) {
    fileName = avatarCacheFileName(cacheKey);
    try {
      const diskUri = backend.readUri(fileName);
      if (diskUri) {
        bitmaps.set(cacheKey, diskUri);
        return diskUri;
      }
    } catch {
      // Disk misses fall through cleanly to Skia rasterization.
    }
  }
  let uri: string | null = null;
  try {
    const side = avatarPixelSize(px, 1);
    const sizedXml = withSvgDimensions(xml, side);
    if (backend && byteRasterizer) {
      const bytes = byteRasterizer(sizedXml, side);
      if (bytes && bytes.length > 0) {
        const diskUri = backend.writePng(fileName ?? avatarCacheFileName(cacheKey), bytes);
        if (diskUri) {
          bitmaps.set(cacheKey, diskUri);
          return diskUri;
        }
      }
    }
    const draw = rasterizer;
    if (!draw) return null;
    const png = draw(sizedXml, side);
    uri = png ? `data:image/png;base64,${png}` : null;
  } catch {
    uri = null;
  }
  bitmaps.set(cacheKey, uri);
  return uri;
}
