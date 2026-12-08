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
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key) as V;
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > limit) {
        const oldest = map.keys().next();
        if (oldest.done) break;
        map.delete(oldest.value);
      }
    },
    clear() {
      map.clear();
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

/** What a still avatar's bitmap shows, as a key. Leaves out the per-instance id on purpose. */
export function avatarBitmapKey(
  spec: KitFaceSpec,
  estado: EstadoDoKit,
  px: number,
  claro: boolean,
  chapado?: boolean,
): string {
  return [
    spec.nome,
    spec.cor,
    spec.tipo,
    spec.olho,
    spec.acessorio ?? "",
    hashText(spec.corpo.d),
    estado,
    px,
    claro ? 1 : 0,
    chapado ? 1 : 0,
  ].join("|");
}

/**
 * Sets the root `<svg>`'s width and height to `px`: Skia draws an SVG at the size it says, not at the surface's,
 * so without them the avatar would sit small in a corner of the bitmap (the viewBox scales the drawing).
 */
export function withSvgDimensions(xml: string, px: number): string {
  const side = avatarPixelSize(px, 1);
  return xml.replace(/<svg\b([^>]*)>/, (_whole, attrs: string) => {
    const rest = attrs.replace(/\s(?:width|height)=["'][^"']*["']/g, "");
    return `<svg width="${side}" height="${side}"${rest}>`;
  });
}

/** Draws an SVG (already sized) into a square PNG of `px` pixels and returns its base64, or null. */
export type AvatarRasterizer = (xml: string, px: number) => string | null;

let rasterizer: AvatarRasterizer | null = null;
const bitmaps = createLruCache<string, string | null>(MAX_AVATAR_BITMAP_CACHE);
const sources = createLruCache<string, { uri: string }>(MAX_AVATAR_BITMAP_CACHE);

/** Hands in the Skia drawing (null takes it away). Called once by the component that loads Skia. */
export function setAvatarRasterizer(next: AvatarRasterizer | null): void {
  rasterizer = next;
  bitmaps.clear();
  sources.clear();
}

/** Empties the bitmap cache (tests, a theme or memory change). */
export function clearAvatarBitmaps(): void {
  bitmaps.clear();
  sources.clear();
}

/** Reads an already-rasterized bitmap URI without triggering SVG generation or Skia drawing. */
export function peekBotAvatarUri(cacheKey: string): string | null | undefined {
  return bitmaps.get(cacheKey);
}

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
 * The avatar as a `data:image/png;base64,…` address, drawn once per key; null when Skia isn't there or can't draw
 * it, and the caller then draws the SVG itself. A miss is remembered so a failing bot isn't drawn on every render.
 */
export function rasterizeBotAvatarUri(cacheKey: string, xml: string, px: number): string | null {
  const hit = bitmaps.get(cacheKey);
  if (hit !== undefined) return hit;
  const draw = rasterizer;
  if (!draw) return null;
  let uri: string | null = null;
  try {
    const side = avatarPixelSize(px, 1);
    const png = draw(withSvgDimensions(xml, side), side);
    uri = png ? `data:image/png;base64,${png}` : null;
  } catch {
    uri = null;
  }
  bitmaps.set(cacheKey, uri);
  return uri;
}
