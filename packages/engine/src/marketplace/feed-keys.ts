/**
 * A Marketplace feed item's key in a workspace's Marketplace (docs/adr/doug-0151-marketplace-feed.md): `feed-<id>`
 * beside `builtin-…` and `listing-…`. Apart from `feed.ts` so `origin.ts` stays free of imports back into the engine.
 */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const feedItemKey = (id: string) => `feed-${id}`;

export function feedIdFromKey(itemKey: string): string | null {
  if (!itemKey.startsWith("feed-")) return null;
  const id = itemKey.slice("feed-".length);
  return UUID_RE.test(id) ? id.toLowerCase() : null;
}

export function listingIdFromKey(key: string) {
  const id = key.startsWith("listing-") ? key.slice(8) : "";
  return UUID_RE.test(id) ? id.toLowerCase() : null;
}
