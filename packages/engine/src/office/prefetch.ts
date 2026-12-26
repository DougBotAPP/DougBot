/** Maximum concurrent asset reads during Office/PDF exports. */
export const EXPORT_MEDIA_CONCURRENCY = 12;

/**
 * Prefetches each unique key once with bounded concurrency (`limit`) into a `Map`.
 * Callers then read from the `Map` in document order so emitted XML/PDF bytes remain deterministic.
 */
export async function prefetchMap<K, V>(
  keys: Iterable<K>,
  load: (key: K) => Promise<V>,
  limit = EXPORT_MEDIA_CONCURRENCY,
): Promise<Map<K, V>> {
  const unique = [...new Set(keys)];
  const out = new Map<K, V>();
  if (unique.length === 0) return out;
  let next = 0;
  const workers = Math.min(Math.max(1, limit), unique.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < unique.length) {
        const key = unique[next++];
        if (key === undefined) break;
        out.set(key, await load(key));
      }
    }),
  );
  return out;
}
