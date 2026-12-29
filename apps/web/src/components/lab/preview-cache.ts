import { previewBody } from "@dougbot/client/lib/message-body";
import type { TFunction } from "i18next";

export const PREVIEW_CACHE_MAX = 500;

const cache = new Map<string, string>();
const metaKeyByRef = new WeakMap<Record<string, unknown>, string>();

function metaKeyOf(meta: Record<string, unknown> | null | undefined): string {
  if (!meta) return "";
  let cached = metaKeyByRef.get(meta);
  if (cached !== undefined) return cached;
  let hasKeys = false;
  for (const _ in meta) {
    hasKeys = true;
    break;
  }
  cached = hasKeys ? JSON.stringify(meta) : "";
  metaKeyByRef.set(meta, cached);
  return cached;
}

function mediaKindKeyOf(mediaKind: unknown): string {
  if (mediaKind == null) return "";
  return typeof mediaKind === "string" ? mediaKind : JSON.stringify(mediaKind);
}

/**
 * Bounded LRU wrapper around `previewBody` keyed by `(locale, text, metaKey, mediaKind)` so sidebar search keystrokes
 * and unread/status re-renders reuse formatted last-message lines without reparsing Markdown or running i18n per row.
 */
export function previewBodyCached(
  t: TFunction,
  locale: string,
  text: string,
  meta: Record<string, unknown> | null | undefined,
  mediaKind?: unknown,
): string {
  const key = `${locale}\0${mediaKindKeyOf(mediaKind)}\0${metaKeyOf(meta)}\0${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const value = previewBody(t, text, meta ?? null, mediaKind);
  if (cache.size >= PREVIEW_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

/** Clears the cached preview lines (for tests). */
export function clearPreviewBodyCache(): void {
  cache.clear();
}

/** Current number of entries held in the preview LRU cache (for tests). */
export function previewBodyCacheSize(): number {
  return cache.size;
}
